//! In-memory structure graph with stable ids, generations and a disposable on-disk cache.

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use wonder_core::*;

/// How many recent change-sets are retained.
pub const GEN_RING: usize = 100;
/// Maximum search results.
pub const SEARCH_HITS: usize = 193;
/// Mixed into presentation seeds so they stay stable across runs.
pub const LAYOUT_SEED: u32 = 32008;
/// Children shown per folder before the rest are aggregated.
pub const MAX_CHILDREN_VIEW: usize = 2000;
/// Global safety cap on real nodes returned by one view, independent of depth. It is high enough
/// that normal projects are shown in full (the IDE defaults to depth 0 = all depths); it only
/// protects the framed JSON-RPC channel from an unbounded response. Callers may pass a lower cap.
pub const VIEW_NODE_BUDGET: usize = 25_000;

#[derive(Debug, Clone)]
pub struct Entry {
    pub rel: String,
    pub kind: NodeKind,
    pub size: u64,
    pub modified: Option<u64>,
    pub file_id: Option<(u64, u64)>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Graph {
    pub schema: u32,
    pub root_name: String,
    pub generation: u64,
    next_id: u64,
    nodes: HashMap<u64, Node>,
    by_path: HashMap<String, u64>,
    #[serde(default)]
    pub ring: VecDeque<ChangeSet>,
    #[serde(skip)]
    kids: HashMap<u64, Vec<u64>>,
}

#[derive(Debug, Clone, Copy)]
pub enum Scope<'a> {
    /// Everything: entries are the full tree.
    Full,
    /// Direct children of these directories only (plus whatever new subtrees were scanned).
    Dirs(&'a [String]),
}

#[derive(Serialize)]
pub struct View {
    pub nodes: Vec<Node>,
    pub edges: Vec<Edge>,
    pub focus: u64,
    /// True when the global node budget stopped traversal before `depth` was reached.
    #[serde(default)]
    pub truncated: bool,
}

fn seed_for(rel: &str) -> u32 {
    (fnv1a(rel.as_bytes()) as u32) ^ LAYOUT_SEED
}

fn same_object(old: &Node, new: &Entry) -> bool {
    if old.kind != new.kind || old.file_id.is_none() || old.file_id != new.file_id {
        return false;
    }
    let old_name = old.rel_path.rsplit('/').next().unwrap_or("");
    let new_name = new.rel.rsplit('/').next().unwrap_or("");
    match old.kind {
        NodeKind::File | NodeKind::Symlink => old.size == new.size && old.modified == new.modified,
        _ => old.modified == new.modified || old_name == new_name,
    }
}

impl Graph {
    pub fn new(root_name: &str) -> Self {
        let mut g = Graph {
            schema: SCHEMA_REV,
            root_name: root_name.to_string(),
            generation: 0,
            next_id: 1,
            nodes: HashMap::new(),
            by_path: HashMap::new(),
            ring: VecDeque::new(),
            kids: HashMap::new(),
        };
        let id = g.alloc();
        g.nodes.insert(id, Node {
            id,
            kind: NodeKind::Workspace,
            rel_path: String::new(),
            name: root_name.to_string(),
            parent: None,
            ext: None,
            size: 0,
            modified: None,
            file_id: None,
            last_seen_gen: 0,
            metadata_version: METADATA_REV,
            seed: seed_for(""),
        });
        g.by_path.insert(String::new(), id);
        g
    }

    fn alloc(&mut self) -> u64 {
        let id = self.next_id;
        self.next_id += 1;
        id
    }

    pub fn node_count(&self) -> usize {
        self.nodes.len()
    }
    /// Every node in the map (including the workspace root), ordered by relative path. Used for
    /// complete exports so snapshots are not bounded by the interactive view budget.
    pub fn all_nodes(&self) -> Vec<&Node> {
        let mut v: Vec<&Node> = self.nodes.values().collect();
        v.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
        v
    }
    pub fn edge_count(&self) -> usize {
        self.nodes.len().saturating_sub(1)
    }
    pub fn root_id(&self) -> u64 {
        self.by_path[""]
    }
    pub fn get(&self, id: u64) -> Option<&Node> {
        self.nodes.get(&id)
    }
    pub fn by_rel(&self, rel: &str) -> Option<&Node> {
        self.by_path.get(rel).and_then(|i| self.nodes.get(i))
    }
    pub fn dir_paths(&self) -> Vec<String> {
        self.nodes
            .values()
            .filter(|n| matches!(n.kind, NodeKind::Directory | NodeKind::Workspace))
            .map(|n| n.rel_path.clone())
            .collect()
    }

    fn rebuild_kids(&mut self) {
        let mut k: HashMap<u64, Vec<u64>> = HashMap::new();
        for n in self.nodes.values() {
            if let Some(p) = n.parent {
                k.entry(p).or_default().push(n.id);
            }
        }
        self.kids = k;
    }

    pub fn child_count(&self, id: u64) -> usize {
        self.kids.get(&id).map(|v| v.len()).unwrap_or(0)
    }

    pub fn children(&self, id: u64) -> Vec<&Node> {
        let mut v: Vec<&Node> = self
            .kids
            .get(&id)
            .map(|ids| ids.iter().filter_map(|i| self.nodes.get(i)).collect())
            .unwrap_or_default();
        v.sort_by(|a, b| {
            let da = matches!(a.kind, NodeKind::Directory);
            let db = matches!(b.kind, NodeKind::Directory);
            db.cmp(&da).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
        });
        v
    }

    fn remove_subtree(&mut self, id: u64, kids: &HashMap<u64, Vec<u64>>, removed: &mut Vec<String>) {
        let mut stack = vec![id];
        while let Some(i) = stack.pop() {
            if let Some(cs) = kids.get(&i) {
                stack.extend(cs.iter().copied());
            }
            if let Some(n) = self.nodes.remove(&i) {
                self.by_path.remove(&n.rel_path);
                removed.push(n.rel_path);
            }
        }
    }

    fn repath_subtree(&mut self, id: u64, kids: &HashMap<u64, Vec<u64>>, old: &str, new: &str) {
        let mut ids = vec![id];
        let mut i = 0;
        while i < ids.len() {
            if let Some(cs) = kids.get(&ids[i]) {
                ids.extend(cs.iter().copied());
            }
            i += 1;
        }
        // Remove all old keys first so a shifted subtree cannot collide with itself.
        let mut moved: Vec<(u64, String)> = vec![];
        for i in ids {
            let Some(n) = self.nodes.get_mut(&i) else { continue };
            let old_path = n.rel_path.clone();
            let np = if old_path == old { new.to_string() } else { format!("{new}{}", &old_path[old.len()..]) };
            n.name = np.rsplit('/').next().unwrap_or("").to_string();
            n.rel_path = np.clone();
            self.by_path.remove(&old_path);
            moved.push((i, np));
        }
        for (i, np) in moved {
            self.by_path.insert(np, i);
        }
    }

    /// Apply a scan result. Paths keep their ids; unambiguous moves keep ids too;
    /// anything uncertain becomes delete + create.
    pub fn reconcile(&mut self, scope: Scope, entries: Vec<Entry>) -> ChangeSet {
        self.generation += 1;
        let gen = self.generation;
        let kids = self.kids.clone();
        let seen: HashMap<&str, &Entry> = entries.iter().map(|e| (e.rel.as_str(), e)).collect();

        // Candidates for removal: nodes that were in scope but not seen.
        let in_scope_unseen = |g: &Graph| -> Vec<u64> {
            g.nodes
                .values()
                .filter(|n| n.id != g.root_id() && !seen.contains_key(n.rel_path.as_str()))
                .filter(|n| match scope {
                    Scope::Full => true,
                    Scope::Dirs(dirs) => parent_rel(&n.rel_path).map(|p| dirs.iter().any(|d| d == p)).unwrap_or(false),
                })
                .map(|n| n.id)
                .collect()
        };

        let mut cs = ChangeSet { generation: gen, at_ms: now_ms(), ..Default::default() };

        // --- rename detection: directories first (shallowest first), then files ---
        for pass_dirs in [true, false] {
            let unseen = in_scope_unseen(self);
            let mut by_fid: HashMap<(u64, u64), Vec<u64>> = HashMap::new();
            for id in &unseen {
                let n = &self.nodes[id];
                if (n.kind == NodeKind::Directory) == pass_dirs && n.kind != NodeKind::Workspace {
                    if let Some(f) = n.file_id {
                        by_fid.entry(f).or_default().push(*id);
                    }
                }
            }
            let mut new_by_fid: HashMap<(u64, u64), Vec<&Entry>> = HashMap::new();
            for e in &entries {
                if !self.by_path.contains_key(&e.rel) && (e.kind == NodeKind::Directory) == pass_dirs {
                    if let Some(f) = e.file_id {
                        new_by_fid.entry(f).or_default().push(e);
                    }
                }
            }
            let mut pairs: Vec<(u64, String)> = vec![];
            for (fid, olds) in &by_fid {
                if let (1, Some(news)) = (olds.len(), new_by_fid.get(fid)) {
                    if news.len() == 1 && same_object(&self.nodes[&olds[0]], news[0]) {
                        pairs.push((olds[0], news[0].rel.clone()));
                    }
                }
            }
            pairs.sort_by_key(|(_, new)| new.matches('/').count());
            for (id, new_rel) in pairs {
                // The destination might have been claimed by an earlier subtree move.
                if self.by_path.contains_key(&new_rel) {
                    continue;
                }
                let old_rel = self.nodes[&id].rel_path.clone();
                self.repath_subtree(id, &kids, &old_rel, &new_rel);
                cs.renamed.push((old_rel, new_rel));
            }
        }

        // --- removals ---
        let mut removed = vec![];
        let mut doomed = in_scope_unseen(self);
        // Ancestors first, so a removed folder takes its subtree in one pass.
        doomed.sort_by_key(|i| self.nodes[i].rel_path.matches('/').count());
        for id in doomed {
            if self.nodes.contains_key(&id) {
                self.remove_subtree(id, &kids, &mut removed);
            }
        }
        cs.removed = removed;

        // --- upserts: shallowest first so parents exist ---
        let mut sorted: Vec<&Entry> = entries.iter().collect();
        sorted.sort_by_key(|e| e.rel.matches('/').count());
        for e in sorted {
            let parent_path = parent_rel(&e.rel).unwrap_or("");
            let parent = self.by_path.get(parent_path).copied();
            let Some(parent) = parent else { continue };
            let name = e.rel.rsplit('/').next().unwrap_or("").to_string();
            let ext = if e.kind == NodeKind::File {
                name.rsplit_once('.').filter(|(a, _)| !a.is_empty()).map(|(_, x)| x.to_lowercase())
            } else {
                None
            };
            if let Some(&id) = self.by_path.get(&e.rel) {
                let n = self.nodes.get_mut(&id).unwrap();
                n.kind = e.kind;
                n.size = e.size;
                n.modified = e.modified;
                n.file_id = e.file_id;
                n.parent = Some(parent);
                n.ext = ext;
                n.last_seen_gen = gen;
                n.metadata_version = METADATA_REV;
            } else {
                let id = self.alloc();
                self.nodes.insert(id, Node {
                    id,
                    kind: e.kind,
                    rel_path: e.rel.clone(),
                    name,
                    parent: Some(parent),
                    ext,
                    size: e.size,
                    modified: e.modified,
                    file_id: e.file_id,
                    last_seen_gen: gen,
                    metadata_version: METADATA_REV,
                    seed: seed_for(&e.rel),
                });
                self.by_path.insert(e.rel.clone(), id);
                cs.added.push(e.rel.clone());
            }
        }
        if let Some(r) = self.nodes.get_mut(&self.by_path[""]) {
            r.last_seen_gen = gen;
        }

        self.rebuild_kids();
        if !cs.is_empty() {
            self.ring.push_back(cs.clone());
            while self.ring.len() > GEN_RING {
                self.ring.pop_front();
            }
        }
        cs
    }

    pub fn search(&self, q: &str) -> Vec<&Node> {
        let q = q.trim().to_lowercase();
        if q.is_empty() {
            return vec![];
        }
        let mut hits: Vec<&Node> = self
            .nodes
            .values()
            .filter(|n| n.kind != NodeKind::Workspace && n.rel_path.to_lowercase().contains(&q))
            .collect();
        hits.sort_by(|a, b| {
            let an = a.name.to_lowercase().contains(&q);
            let bn = b.name.to_lowercase().contains(&q);
            bn.cmp(&an).then_with(|| a.rel_path.len().cmp(&b.rel_path.len())).then_with(|| a.rel_path.cmp(&b.rel_path))
        });
        hits.truncate(SEARCH_HITS);
        hits
    }

    /// Computed folder map: `focus` as root, descendants to `depth`. Wide folders are aggregated.
    /// A global budget (`VIEW_NODE_BUDGET`) also bounds the total number of real nodes returned.
    /// Pass `usize::MAX` (the service maps RPC depth 0 to this) for no depth limit at all.
    pub fn view(&self, focus_rel: &str, depth: usize, show_hidden: bool) -> Option<View> {
        self.view_with_budget(focus_rel, depth, show_hidden, VIEW_NODE_BUDGET)
    }

    /// Same as [`Graph::view`], with an explicit global cap on real nodes. When the cap is reached
    /// a single virtual continuation node is appended and `truncated` is set.
    pub fn view_with_budget(&self, focus_rel: &str, depth: usize, show_hidden: bool, max_nodes: usize) -> Option<View> {
        let focus = self.by_rel(focus_rel)?;
        let max_nodes = max_nodes.max(1);
        let mut nodes = vec![focus.clone()];
        let mut edges = vec![];
        let mut frontier = vec![(focus.id, 0usize)];
        let mut virt: u64 = u64::MAX;
        let mut truncated_parent: Option<u64> = None;

        'walk: while let Some((id, d)) = frontier.pop() {
            if d >= depth {
                continue;
            }
            let kids: Vec<&Node> = self.children(id).into_iter().filter(|n| show_hidden || !n.name.starts_with('.')).collect();
            let total = kids.len();
            for k in kids.iter().take(MAX_CHILDREN_VIEW) {
                if nodes.len() >= max_nodes {
                    truncated_parent = Some(id);
                    break 'walk;
                }
                nodes.push((*k).clone());
                edges.push(Edge { from: id, to: k.id, kind: "contains".into() });
                if matches!(k.kind, NodeKind::Directory) {
                    frontier.push((k.id, d + 1));
                }
            }
            if total > MAX_CHILDREN_VIEW {
                if nodes.len() >= max_nodes {
                    truncated_parent = Some(id);
                    break;
                }
                let parent_path = &self.nodes[&id].rel_path;
                nodes.push(Node {
                    id: virt,
                    kind: NodeKind::Virtual,
                    rel_path: parent_path.clone(),
                    name: format!("… {} more", total - MAX_CHILDREN_VIEW),
                    parent: Some(id),
                    ext: None,
                    size: 0,
                    modified: None,
                    file_id: None,
                    last_seen_gen: self.generation,
                    metadata_version: METADATA_REV,
                    seed: 0,
                });
                edges.push(Edge { from: id, to: virt, kind: "contains".into() });
                virt -= 1;
            }
        }
        if let Some(parent) = truncated_parent {
            let parent_path = self.nodes.get(&parent).map(|n| n.rel_path.clone()).unwrap_or_default();
            nodes.push(Node {
                id: virt,
                kind: NodeKind::Virtual,
                rel_path: parent_path,
                name: format!("… view limited to {max_nodes} nodes — focus a folder or reduce depth"),
                parent: Some(parent),
                ext: None,
                size: 0,
                modified: None,
                file_id: None,
                last_seen_gen: self.generation,
                metadata_version: METADATA_REV,
                seed: 0,
            });
            edges.push(Edge { from: parent, to: virt, kind: "contains".into() });
        }
        Some(View { nodes, edges, focus: focus.id, truncated: truncated_parent.is_some() })
    }

    // ---- cache ----

    pub fn save(&self, path: &Path) -> std::io::Result<()> {
        if let Some(p) = path.parent() {
            std::fs::create_dir_all(p)?;
        }
        let tmp = path.with_extension("tmp");
        std::fs::write(&tmp, serde_json::to_vec(self).map_err(std::io::Error::other)?)?;
        std::fs::rename(tmp, path)
    }

    /// Returns None for missing, corrupt or newer-schema caches; the caller rebuilds.
    pub fn load(path: &Path) -> Option<Graph> {
        let bytes = std::fs::read(path).ok()?;
        let mut g: Graph = serde_json::from_slice(&bytes).ok()?;
        if g.schema != SCHEMA_REV || !g.by_path.contains_key("") {
            return None;
        }
        let ids: HashSet<u64> = g.nodes.keys().copied().collect();
        if g.nodes.values().any(|n| n.parent.map(|p| !ids.contains(&p)).unwrap_or(false) && n.kind != NodeKind::Workspace) {
            return None;
        }
        g.rebuild_kids();
        Some(g)
    }
}

pub fn cache_file_for(root: &Path) -> PathBuf {
    let base = std::env::var_os("XDG_CACHE_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".cache")))
        .unwrap_or_else(std::env::temp_dir);
    let key = fnv1a(root.to_string_lossy().as_bytes());
    base.join("wonder-dev").join(format!("{key:016x}.json"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn e(rel: &str, kind: NodeKind, size: u64, mtime: u64, fid: u64) -> Entry {
        Entry { rel: rel.into(), kind, size, modified: Some(mtime), file_id: Some((1, fid)) }
    }

    #[test]
    fn ids_stable_and_rename_detected() {
        let mut g = Graph::new("p");
        g.reconcile(Scope::Full, vec![
            e("src", NodeKind::Directory, 0, 1, 10),
            e("src/a.ts", NodeKind::File, 5, 7, 11),
        ]);
        let id = g.by_rel("src/a.ts").unwrap().id;
        let cs = g.reconcile(Scope::Full, vec![
            e("src", NodeKind::Directory, 0, 1, 10),
            e("src/b.ts", NodeKind::File, 5, 7, 11),
        ]);
        assert_eq!(cs.renamed, vec![("src/a.ts".to_string(), "src/b.ts".to_string())]);
        assert_eq!(g.by_rel("src/b.ts").unwrap().id, id);
        assert!(g.by_rel("src/a.ts").is_none());
    }

    #[test]
    fn folder_rename_moves_descendants() {
        let mut g = Graph::new("p");
        g.reconcile(Scope::Full, vec![
            e("a", NodeKind::Directory, 0, 1, 10),
            e("a/x.ts", NodeKind::File, 1, 2, 11),
        ]);
        let xid = g.by_rel("a/x.ts").unwrap().id;
        let cs = g.reconcile(Scope::Full, vec![
            e("z", NodeKind::Directory, 0, 1, 10),
            e("z/x.ts", NodeKind::File, 1, 2, 11),
        ]);
        assert_eq!(cs.renamed.len(), 1);
        assert!(cs.added.is_empty() && cs.removed.is_empty());
        assert_eq!(g.by_rel("z/x.ts").unwrap().id, xid);
    }

    #[test]
    fn reused_inode_with_new_content_is_not_merged() {
        let mut g = Graph::new("p");
        g.reconcile(Scope::Full, vec![e("a.txt", NodeKind::File, 5, 7, 11)]);
        let cs = g.reconcile(Scope::Full, vec![e("b.txt", NodeKind::File, 99, 50, 11)]);
        assert!(cs.renamed.is_empty());
        assert_eq!(cs.added, vec!["b.txt"]);
        assert_eq!(cs.removed, vec!["a.txt"]);
    }

    #[test]
    fn scoped_reconcile_only_touches_scope() {
        let mut g = Graph::new("p");
        g.reconcile(Scope::Full, vec![
            e("a", NodeKind::Directory, 0, 1, 10),
            e("a/x", NodeKind::File, 1, 1, 11),
            e("b", NodeKind::Directory, 0, 1, 12),
            e("b/y", NodeKind::File, 1, 1, 13),
        ]);
        let dirs = vec!["a".to_string()];
        let cs = g.reconcile(Scope::Dirs(&dirs), vec![]);
        assert_eq!(cs.removed, vec!["a/x"]);
        assert!(g.by_rel("b/y").is_some());
    }

    #[test]
    fn wide_folders_are_aggregated() {
        let mut g = Graph::new("p");
        let count = MAX_CHILDREN_VIEW + 200;
        let es: Vec<Entry> = (0..count).map(|i| e(&format!("f{i}.txt"), NodeKind::File, 1, 1, 100 + i as u64)).collect();
        g.reconcile(Scope::Full, es);
        let v = g.view("", 1, true).unwrap();
        assert_eq!(v.nodes.len(), 1 + MAX_CHILDREN_VIEW + 1);
        assert!(v.nodes.iter().any(|n| n.kind == NodeKind::Virtual));
    }

    #[test]
    fn unlimited_depth_returns_deep_chains() {
        let mut g = Graph::new("p");
        let mut entries = Vec::new();
        let mut rel = String::new();
        for i in 0..90 {
            rel.push_str(&format!("d{i}"));
            entries.push(e(&rel, NodeKind::Directory, 0, 1, 100 + i as u64));
            rel.push('/');
        }
        entries.push(e(&format!("{rel}leaf.ts"), NodeKind::File, 1, 1, 999));
        g.reconcile(Scope::Full, entries);
        let limited = g.view("", 64, true).unwrap();
        assert!(!limited.nodes.iter().any(|n| n.rel_path.ends_with("leaf.ts")));
        let all = g.view("", usize::MAX, true).unwrap();
        assert!(all.nodes.iter().any(|n| n.rel_path.ends_with("leaf.ts")));
        assert!(!all.truncated);
    }

    #[test]
    fn cache_roundtrip_and_corruption() {
        let d = std::env::temp_dir().join(format!("wd-test-{}", now_ms()));
        let p = d.join("c.json");
        let mut g = Graph::new("p");
        g.reconcile(Scope::Full, vec![e("a", NodeKind::File, 1, 1, 1)]);
        g.save(&p).unwrap();
        assert!(Graph::load(&p).is_some());
        std::fs::write(&p, b"{not json").unwrap();
        assert!(Graph::load(&p).is_none());
        let _ = std::fs::remove_dir_all(d);
    }
}
