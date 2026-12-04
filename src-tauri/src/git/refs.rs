//! Worktrees, refs, upstream tracking and stopped operations.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::thread;

use super::models::{RefKind, Reference, Tracking, Worktree};
use super::runner::{Git, RunOptions};
use crate::error::AppResult;

const REF_PREFIXES: &[(&str, RefKind)] = &[
    ("refs/heads/", RefKind::Local),
    ("refs/remotes/", RefKind::Remote),
    ("refs/tags/", RefKind::Tag),
];
const REF_FORMAT: &str = "--format=%(refname)%00%(HEAD)%00%(worktreepath)%00%(symref)%00%(objectname)%00%(*objectname)%00%(upstream)%00%(upstream:remoteref)";
const LOCAL_PREFIX: &str = "refs/heads/";
const REMOTE_PREFIX: &str = "refs/remotes/";
/// Remote preferred when a local branch has same-name remote branches on several remotes.
const PREFERRED_REMOTE: &str = "origin";

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Counts {
    pub ahead: u32,
    pub behind: u32,
}

/// A worktree entry from `git worktree list` before counts are read.
struct Entry {
    path: String,
    branch: Option<String>,
    unavailable: bool,
}

impl Git {
    /// Every worktree of the repository, main first, with change and upstream counts. A
    /// worktree whose folder belongs to another repository, or whose top level is somewhere
    /// else (`core.worktree`), is marked unavailable so it is never used.
    pub fn worktrees(&self) -> AppResult<Vec<Worktree>> {
        self.list_worktrees(true)
    }

    /// Like [`Git::worktrees`] but without reading each worktree's status, so `changes` is
    /// `None`. Status is the slow part of the listing in a large worktree.
    pub fn worktrees_uncounted(&self) -> AppResult<Vec<Worktree>> {
        self.list_worktrees(false)
    }

    fn list_worktrees(&self, count_changes: bool) -> AppResult<Vec<Worktree>> {
        let output = self.run(
            &["worktree", "list", "--porcelain", "-z"],
            RunOptions::default(),
        )?;
        let entries: Vec<Entry> = output.split("\0\0").filter_map(parse_entry).collect();
        let upstreams = self.upstream_counts()?;
        let common = self.common_dir()?;
        let checked: Vec<(bool, Option<u32>)> = entries
            .chunks(PARALLEL_STATUS)
            .flat_map(|batch| {
                thread::scope(|scope| {
                    let handles: Vec<_> = batch
                        .iter()
                        .map(|entry| scope.spawn(|| inspect(entry, &common, count_changes)))
                        .collect();
                    handles
                        .into_iter()
                        .map(|handle| handle.join().unwrap_or((false, None)))
                        .collect::<Vec<_>>()
                })
            })
            .collect();
        Ok(entries
            .into_iter()
            .zip(checked)
            .enumerate()
            .map(|(position, (entry, (usable, changes)))| {
                let counts = entry
                    .branch
                    .as_ref()
                    .and_then(|b| upstreams.get(b))
                    .copied();
                Worktree {
                    name: folder_name(&entry.path),
                    is_main: position == 0,
                    changes,
                    ahead: counts.map(|c| c.ahead),
                    behind: counts.map(|c| c.behind),
                    path: entry.path,
                    branch: entry.branch,
                    unavailable: !usable,
                }
            })
            .collect())
    }

    /// Absolute path of the repository's common Git folder.
    pub fn common_dir(&self) -> AppResult<PathBuf> {
        let output = self.run(
            &["rev-parse", "--path-format=absolute", "--git-common-dir"],
            RunOptions::default(),
        )?;
        let path = PathBuf::from(output.trim_end_matches(['\n', '\r']));
        Ok(dunce::canonicalize(&path).unwrap_or(path))
    }

    /// The top folder of the worktree that contains `self.path()`.
    pub fn worktree_root(&self) -> AppResult<String> {
        let output = self.run(&["rev-parse", "--show-toplevel"], RunOptions::default())?;
        Ok(output.trim_end_matches(['\n', '\r']).to_string())
    }

    pub fn references(&self) -> AppResult<Vec<Reference>> {
        let refs = self.run(
            &[
                "for-each-ref",
                REF_FORMAT,
                "refs/heads",
                "refs/remotes",
                "refs/tags",
            ],
            RunOptions::default(),
        )?;
        let stashes = self.run(
            &["stash", "list", "-z", "--format=%gd%x1f%H%x1f%gs"],
            RunOptions::default(),
        )?;
        let parsed: Vec<(Reference, Upstream)> = refs.lines().filter_map(parse_reference).collect();
        let mut references = with_remote_branches(parsed, || self.remotes())?;
        references.extend(stashes.split('\0').filter_map(parse_stash));
        Ok(references)
    }

    pub fn remotes(&self) -> AppResult<Vec<String>> {
        let output = self.run(&["remote"], RunOptions::default())?;
        Ok(output.lines().map(str::to_string).collect())
    }

    /// Upstream of the checked-out branch, when it has one that exists.
    pub fn tracking(&self) -> AppResult<Option<Tracking>> {
        let head = self.run(
            &["symbolic-ref", "--quiet", "HEAD"],
            RunOptions::accepting(&[0, 1]),
        )?;
        let head = head.trim();
        let Some(branch) = head.strip_prefix("refs/heads/") else {
            return Ok(None);
        };
        let fields = self.run(
            &[
                "for-each-ref",
                "--format=%(upstream:remotename)%00%(upstream:remoteref)%00%(upstream)",
                head,
            ],
            RunOptions::default(),
        )?;
        let parts: Vec<&str> = fields.trim_end().split('\0').collect();
        let [remote, target, upstream] = parts[..] else {
            return Ok(None);
        };
        if remote.is_empty() || !target.starts_with("refs/heads/") || upstream.is_empty() {
            return Ok(None);
        }
        if self.resolve_commit(upstream)?.is_none() {
            return Ok(None);
        }
        let range = format!("HEAD...{upstream}");
        let counts = self.run(
            &["rev-list", "--left-right", "--count", &range, "--"],
            RunOptions::default(),
        )?;
        let numbers: Vec<u32> = counts
            .split_whitespace()
            .filter_map(|n| n.parse().ok())
            .collect();
        let [ahead, behind] = numbers[..] else {
            return Ok(None);
        };
        Ok(Some(Tracking {
            branch: branch.to_string(),
            remote: remote.to_string(),
            target: target.to_string(),
            ahead,
            behind,
        }))
    }

    /// Ahead and behind counts for every local branch with an upstream, from one `for-each-ref`.
    fn upstream_counts(&self) -> AppResult<HashMap<String, Counts>> {
        let output = self.run(
            &[
                "for-each-ref",
                "--format=%(refname:lstrip=2)%00%(upstream)%00%(upstream:track,nobracket)",
                "refs/heads",
            ],
            RunOptions::default(),
        )?;
        Ok(output
            .lines()
            .filter_map(|line| {
                let fields: Vec<&str> = line.split('\0').collect();
                let [name, upstream, track] = fields[..] else {
                    return None;
                };
                (!upstream.is_empty() && track != "gone")
                    .then(|| (name.to_string(), parse_track(track)))
            })
            .collect())
    }
}

/// Worktrees whose status is read at the same time.
const PARALLEL_STATUS: usize = 4;

/// Whether the entry is a usable worktree of this repository, and its change count when
/// `count_changes` asks for it.
fn inspect(entry: &Entry, common: &Path, count_changes: bool) -> (bool, Option<u32>) {
    if entry.unavailable {
        return (false, None);
    }
    let git = Git::new(&entry.path);
    if !belongs(&git, &entry.path, common) {
        log::warn!(
            "ignoring worktree {} of another repository or folder",
            entry.path
        );
        return (false, None);
    }
    (
        true,
        count_changes.then(|| git.change_count().ok()).flatten(),
    )
}

fn belongs(git: &Git, path: &str, common: &Path) -> bool {
    let Ok(output) = git.run(
        &[
            "rev-parse",
            "--path-format=absolute",
            "--show-toplevel",
            "--git-common-dir",
        ],
        RunOptions::default(),
    ) else {
        return false;
    };
    let lines: Vec<&str> = output.lines().map(|l| l.trim_end_matches('\r')).collect();
    let [top, dir] = lines[..] else {
        return false;
    };
    let canonical = |p: &str| dunce::canonicalize(p).ok();
    canonical(top).is_some_and(|top| Some(top) == canonical(path))
        && canonical(dir).is_some_and(|dir| dir == common)
}

fn parse_entry(record: &str) -> Option<Entry> {
    let fields: Vec<&str> = record.split('\0').filter(|f| !f.is_empty()).collect();
    let path = fields.first()?.strip_prefix("worktree ")?.to_string();
    let branch = fields
        .iter()
        .find_map(|f| f.strip_prefix("branch refs/heads/"))
        .map(str::to_string);
    let flagged = fields
        .iter()
        .any(|f| f.starts_with("prunable") || *f == "bare");
    let unavailable = flagged || !Path::new(&path).is_dir();
    Some(Entry {
        path,
        branch,
        unavailable,
    })
}

/// Last path component, accepting both separators.
pub fn folder_name(path: &str) -> String {
    path.trim_end_matches(['/', '\\'])
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(path)
        .to_string()
}

/// A ref's upstream as `for-each-ref` reports it; both fields are empty when it has none.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct Upstream {
    /// Full name of the upstream ref, such as `refs/remotes/origin/main`.
    id: String,
    /// The branch it tracks on the remote side, such as `refs/heads/main`.
    remote_ref: String,
}

/// A ref and its upstream.
fn parse_reference(line: &str) -> Option<(Reference, Upstream)> {
    let fields: Vec<&str> = line.split('\0').collect();
    let [id, head, worktree, symref, object, peeled, upstream, remote_ref] = fields[..] else {
        return None;
    };
    if !symref.is_empty() {
        return None;
    }
    let (prefix, kind) = REF_PREFIXES.iter().find(|(p, _)| id.starts_with(p))?;
    let target = if peeled.is_empty() { object } else { peeled };
    let reference = Reference {
        id: id.to_string(),
        name: id[prefix.len()..].to_string(),
        kind: *kind,
        target: (!target.is_empty()).then(|| target.to_string()),
        is_head: head == "*",
        worktree_path: (!worktree.is_empty()).then(|| worktree.to_string()),
        subject: None,
        remote_branch: None,
    };
    let upstream = Upstream {
        id: upstream.to_string(),
        remote_ref: remote_ref.to_string(),
    };
    Some((reference, upstream))
}

/// Sets each local branch's remote branch, which always has the branch's own name: its
/// upstream when that remote ref exists and tracks a branch of the same name on the remote,
/// else `refs/remotes/<remote>/<name>` for the first remote that has it, `origin` first.
/// `remotes` is called at most once, and only when some unpaired branch has a same-name
/// candidate.
fn with_remote_branches<F>(
    parsed: Vec<(Reference, Upstream)>,
    remotes: F,
) -> AppResult<Vec<Reference>>
where
    F: FnOnce() -> AppResult<Vec<String>>,
{
    let remote_ids: HashSet<String> = parsed
        .iter()
        .filter(|(r, _)| r.kind == RefKind::Remote)
        .map(|(r, _)| r.id.clone())
        .collect();
    let mut remotes = Some(remotes);
    let mut ordered: Option<Vec<String>> = None;
    let mut references = Vec::with_capacity(parsed.len());
    for (mut reference, upstream) in parsed {
        if reference.kind == RefKind::Local {
            let same_name = upstream
                .remote_ref
                .strip_prefix(LOCAL_PREFIX)
                .is_some_and(|name| name == reference.name);
            reference.remote_branch = if same_name
                && upstream.id.starts_with(REMOTE_PREFIX)
                && remote_ids.contains(&upstream.id)
            {
                Some(upstream.id)
            } else {
                let suffix = format!("/{}", reference.name);
                let has_candidate = remote_ids.iter().any(|id| {
                    id.strip_prefix(REMOTE_PREFIX)
                        .is_some_and(|rest| rest.ends_with(&suffix))
                });
                if has_candidate {
                    if ordered.is_none() {
                        let load = remotes.take().expect("remotes are loaded once");
                        let mut names = load()?;
                        names.sort_by_key(|name| name != PREFERRED_REMOTE);
                        ordered = Some(names);
                    }
                    ordered
                        .as_deref()
                        .unwrap_or_default()
                        .iter()
                        .find_map(|remote| {
                            let id = format!("{REMOTE_PREFIX}{remote}/{}", reference.name);
                            remote_ids.contains(&id).then_some(id)
                        })
                } else {
                    None
                }
            };
        }
        references.push(reference);
    }
    Ok(references)
}

fn parse_stash(record: &str) -> Option<Reference> {
    let fields: Vec<&str> = record
        .trim_start_matches('\n')
        .splitn(3, '\u{1f}')
        .collect();
    let [name, hash, subject] = fields[..] else {
        return None;
    };
    Some(Reference {
        id: name.to_string(),
        name: name.to_string(),
        kind: RefKind::Stash,
        target: Some(hash.to_string()),
        is_head: false,
        worktree_path: None,
        subject: Some(subject.to_string()),
        remote_branch: None,
    })
}

/// Parses `ahead 2, behind 1` as printed by `%(upstream:track,nobracket)`.
pub fn parse_track(text: &str) -> Counts {
    text.split(", ").fold(Counts::default(), |counts, part| {
        let words: Vec<&str> = part.split(' ').collect();
        match words[..] {
            ["ahead", n] => Counts {
                ahead: n.parse().unwrap_or(0),
                ..counts
            },
            ["behind", n] => Counts {
                behind: n.parse().unwrap_or(0),
                ..counts
            },
            _ => counts,
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn track_and_names() {
        assert_eq!(
            parse_track("ahead 2, behind 1"),
            Counts {
                ahead: 2,
                behind: 1
            }
        );
        assert_eq!(
            parse_track("behind 4"),
            Counts {
                ahead: 0,
                behind: 4
            }
        );
        assert_eq!(parse_track(""), Counts::default());
        assert_eq!(folder_name("C:/work/app-feature/"), "app-feature");
        assert_eq!(folder_name(r"C:\work\app"), "app");
    }

    #[test]
    fn references_skip_symbolic_refs() {
        let line = "refs/remotes/origin/HEAD\0 \0\0refs/remotes/origin/main\0abc\0\0\0";
        assert!(parse_reference(line).is_none());
        let (tag, upstream) = parse_reference("refs/tags/v1\0 \0\0\0tagobj\0commit\0\0").unwrap();
        assert_eq!(tag.target.as_deref(), Some("commit"));
        assert_eq!(tag.kind, RefKind::Tag);
        assert_eq!(upstream, Upstream::default());
        let (main, upstream) = parse_reference(
            "refs/heads/main\0*\0/w\0\0abc\0\0refs/remotes/origin/main\0refs/heads/main",
        )
        .unwrap();
        assert_eq!(main.kind, RefKind::Local);
        assert_eq!(upstream.id, "refs/remotes/origin/main");
        assert_eq!(upstream.remote_ref, "refs/heads/main");
        assert_eq!(main.remote_branch, None);
    }

    /// A ref tracking `upstream`, whose branch on the remote side is its last path segments
    /// after the remote name (`refs/remotes/origin/a/b` tracks `refs/heads/a/b`).
    fn parsed(id: &str, upstream: &str) -> (Reference, Upstream) {
        let remote_ref = upstream
            .strip_prefix(REMOTE_PREFIX)
            .and_then(|rest| rest.split_once('/'))
            .map(|(_, branch)| format!("{LOCAL_PREFIX}{branch}"))
            .or_else(|| {
                upstream
                    .starts_with(LOCAL_PREFIX)
                    .then(|| upstream.to_string())
            })
            .unwrap_or_default();
        tracking(id, upstream, &remote_ref)
    }

    fn tracking(id: &str, upstream: &str, remote_ref: &str) -> (Reference, Upstream) {
        parse_reference(&format!("{id}\0 \0\0\0abc\0\0{upstream}\0{remote_ref}")).unwrap()
    }

    fn paired(refs: Vec<(Reference, Upstream)>, remotes: &[&str]) -> Vec<(String, Option<String>)> {
        let names: Vec<String> = remotes.iter().map(|r| r.to_string()).collect();
        with_remote_branches(refs, || Ok(names))
            .unwrap()
            .into_iter()
            .map(|r| (r.id, r.remote_branch))
            .collect()
    }

    fn remote_of(pairs: &[(String, Option<String>)], id: &str) -> Option<String> {
        pairs.iter().find(|(i, _)| i == id).unwrap().1.clone()
    }

    #[test]
    fn local_branches_pair_with_their_upstream() {
        let pairs = paired(
            vec![
                parsed("refs/heads/main", "refs/remotes/origin/main"),
                parsed("refs/heads/old", "refs/remotes/origin/old"),
                parsed("refs/heads/topic", "refs/heads/main"),
                parsed("refs/remotes/origin/main", ""),
                parsed("refs/tags/v1", ""),
            ],
            &["origin"],
        );
        assert_eq!(
            remote_of(&pairs, "refs/heads/main").as_deref(),
            Some("refs/remotes/origin/main")
        );
        assert_eq!(remote_of(&pairs, "refs/heads/old"), None, "gone upstream");
        assert_eq!(
            remote_of(&pairs, "refs/heads/topic"),
            None,
            "local upstream"
        );
        assert_eq!(remote_of(&pairs, "refs/remotes/origin/main"), None);
        assert_eq!(remote_of(&pairs, "refs/tags/v1"), None);
    }

    #[test]
    fn an_upstream_with_another_name_is_not_the_remote_branch() {
        let pairs = paired(
            vec![
                parsed("refs/heads/feat", "refs/remotes/origin/main"),
                parsed("refs/heads/topic", "refs/remotes/origin/main"),
                parsed("refs/heads/fork-topic", "refs/remotes/fork/topic"),
                parsed("refs/remotes/origin/main", ""),
                parsed("refs/remotes/origin/topic", ""),
            ],
            &["origin", "fork"],
        );
        assert_eq!(
            remote_of(&pairs, "refs/heads/feat"),
            None,
            "created from origin/main and never pushed"
        );
        assert_eq!(
            remote_of(&pairs, "refs/heads/topic").as_deref(),
            Some("refs/remotes/origin/topic"),
            "a same-name remote branch still counts"
        );
        assert_eq!(remote_of(&pairs, "refs/heads/fork-topic"), None);
    }

    #[test]
    fn an_upstream_on_another_remote_with_the_same_name_wins() {
        let pairs = paired(
            vec![
                parsed("refs/heads/topic", "refs/remotes/fork/topic"),
                parsed("refs/remotes/origin/topic", ""),
                parsed("refs/remotes/fork/topic", ""),
            ],
            &["origin", "fork"],
        );
        assert_eq!(
            remote_of(&pairs, "refs/heads/topic").as_deref(),
            Some("refs/remotes/fork/topic")
        );
    }

    #[test]
    fn the_upstream_name_comes_from_the_remote_ref_not_the_tracking_ref() {
        // A remote named `team/a` makes `refs/remotes/team/a/topic` ambiguous as text, and a
        // fetch refspec can map any remote branch to any tracking ref.
        let pairs = paired(
            vec![
                tracking(
                    "refs/heads/topic",
                    "refs/remotes/team/a/topic",
                    "refs/heads/topic",
                ),
                tracking(
                    "refs/heads/main",
                    "refs/remotes/mirror/main",
                    "refs/heads/trunk",
                ),
                parsed("refs/remotes/team/a/topic", ""),
                parsed("refs/remotes/mirror/main", ""),
            ],
            &[],
        );
        assert_eq!(
            remote_of(&pairs, "refs/heads/topic").as_deref(),
            Some("refs/remotes/team/a/topic")
        );
        assert_eq!(
            remote_of(&pairs, "refs/heads/main"),
            None,
            "tracks trunk on the remote"
        );
    }

    #[test]
    fn local_branches_fall_back_to_same_name_remote_branches() {
        let pairs = paired(
            vec![
                parsed("refs/heads/pushed", ""),
                parsed("refs/heads/old", "refs/remotes/origin/old"),
                parsed("refs/heads/both", ""),
                parsed("refs/heads/foo", ""),
                parsed("refs/remotes/upstream/pushed", ""),
                parsed("refs/remotes/upstream/old", ""),
                parsed("refs/remotes/upstream/both", ""),
                parsed("refs/remotes/origin/both", ""),
                parsed("refs/remotes/origin/x/foo", ""),
            ],
            &["upstream", "origin"],
        );
        assert_eq!(
            remote_of(&pairs, "refs/heads/pushed").as_deref(),
            Some("refs/remotes/upstream/pushed")
        );
        assert_eq!(
            remote_of(&pairs, "refs/heads/old").as_deref(),
            Some("refs/remotes/upstream/old"),
            "a gone upstream falls back to a same-name branch"
        );
        assert_eq!(
            remote_of(&pairs, "refs/heads/both").as_deref(),
            Some("refs/remotes/origin/both"),
            "origin is preferred"
        );
        assert_eq!(
            remote_of(&pairs, "refs/heads/foo"),
            None,
            "origin/x/foo is not foo"
        );
    }

    #[test]
    fn remotes_are_listed_only_when_needed() {
        let refs = vec![
            parsed("refs/heads/main", "refs/remotes/origin/main"),
            parsed("refs/heads/local", ""),
            parsed("refs/heads/feat", "refs/remotes/origin/main"),
            parsed("refs/remotes/origin/main", ""),
        ];
        let references = with_remote_branches(refs, || panic!("remotes are not needed")).unwrap();
        assert_eq!(references[1].remote_branch, None);
        assert_eq!(references[2].remote_branch, None);
    }
}
