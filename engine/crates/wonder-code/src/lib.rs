//! Code-intelligence layer for Wonder Dev.
//!
//! Pure analysis crate: given file contents it extracts imports, exports and top-level
//! symbols using tree-sitter grammars. Module resolution is a separate, injectable step
//! so the crate stays filesystem-agnostic and unit-testable.

use serde::Serialize;
use std::collections::HashMap;
use std::collections::HashSet;
use std::collections::VecDeque;
use std::fmt::Debug;

pub mod resolution;
pub mod semantic;
pub use resolution::{ModuleResolver, ResolutionDiagnostics};
pub use semantic::{
    BackendState, ResolutionStatus, SemanticAnswer, SemanticConfidence, SemanticLocation,
    SemanticQueryKind, SemanticRelation, SemanticRelationKind, SemanticStatus,
};

// ---------------------------------------------------------------------------
// Semantic backend abstraction
// ---------------------------------------------------------------------------

/// A semantic resolution backend. Tree-sitter structural analysis is the
/// default; an optional LSP adapter can implement this trait later without
/// changing the engine, service, or RPC layers.
///
/// Backends produce a `UsageIndex` from file facts. The engine owns which
/// backend is active; Tree-sitter is always available as the fallback.
pub trait SemanticBackend: Debug + Send + Sync {
    /// Build a usage index from file facts. Returns the index plus a
    /// human-readable backend name for diagnostics.
    fn build_index(
        &self,
        files: &[(&str, &FileFacts)],
    ) -> (UsageIndex, &'static str);

    /// Backend name for logging/diagnostics (e.g. "tree-sitter", "lsp-ts").
    fn name(&self) -> &'static str;

    /// Whether this backend can apply single-file updates to an existing
    /// `UsageIndex` without rebuilding it from all files.
    fn supports_incremental(&self) -> bool {
        false
    }

    /// Apply one file's change to an existing index: `Some(facts)` inserts or
    /// replaces `rel`, `None` removes it. Returns `false` when unsupported so
    /// the caller can fall back to a full rebuild.
    fn update_file_index(
        &self,
        _index: &mut UsageIndex,
        _rel: &str,
        _facts: Option<&FileFacts>,
    ) -> bool {
        false
    }

    /// Optional semantic queries. `None` means this backend cannot answer
    /// semantically (the structural fallback stays in charge). Implementations
    /// must return honest `SemanticAnswer`s — unresolved/ambiguous/unavailable
    /// are first-class statuses, never fabricated targets.
    fn semantic_definition(
        &self,
        _rel: &str,
        _line: u32,
        _name: Option<&str>,
    ) -> Option<semantic::SemanticAnswer> {
        None
    }

    fn semantic_references(
        &self,
        _rel: &str,
        _line: u32,
        _name: Option<&str>,
    ) -> Option<semantic::SemanticAnswer> {
        None
    }

    fn semantic_hover(
        &self,
        _rel: &str,
        _line: u32,
        _name: Option<&str>,
    ) -> Option<semantic::SemanticAnswer> {
        None
    }

    fn semantic_calls(
        &self,
        _rel: &str,
        _line: u32,
        _name: Option<&str>,
    ) -> Option<semantic::SemanticAnswer> {
        None
    }
}

/// Tree-sitter structural analysis backend. Always available, no external
/// dependencies. Provides syntax-level resolution with scope-aware
/// disambiguation and estimated/ambiguous flagging.
#[derive(Debug, Clone, Copy, Default)]
pub struct TreeSitterBackend;

impl SemanticBackend for TreeSitterBackend {
    fn build_index(
        &self,
        files: &[(&str, &FileFacts)],
    ) -> (UsageIndex, &'static str) {
        (UsageIndex::build(files), "tree-sitter")
    }

    fn name(&self) -> &'static str {
        "tree-sitter"
    }

    fn supports_incremental(&self) -> bool {
        true
    }

    fn update_file_index(
        &self,
        index: &mut UsageIndex,
        rel: &str,
        facts: Option<&FileFacts>,
    ) -> bool {
        match facts {
            Some(facts) => index.upsert_file(rel, facts),
            None => index.remove_file(rel),
        }
        true
    }
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/// Hard cap on files analysed per update pass; keeps a pathological project from
/// monopolising the engine worker.
pub const MAX_ANALYSED_FILE_BYTES: u64 = 1024 * 1024;
/// Cap on stored symbols/imports per file so one generated file cannot flood the index.
pub const MAX_ITEMS_PER_FILE: usize = 512;
/// Cap on dependency edges reported to the UI.
pub const MAX_EDGES: usize = 50_000;
/// Cap on impact items returned per query.
pub const MAX_IMPACT_ITEMS: usize = 1000;
/// Cap on BFS expansions (symbols visited) per impact query.
pub const MAX_IMPACT_EXPANSIONS: usize = 500;
/// Hard ceiling for caller-supplied traversal depth.
pub const MAX_IMPACT_DEPTH: u32 = 8;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Language {
    TypeScript,
    Tsx,
    JavaScript,
    Rust,
}

pub fn language_for_path(rel: &str) -> Option<Language> {
    let ext = rel.rsplit('.').next()?.to_ascii_lowercase();
    match ext.as_str() {
        "ts" | "mts" | "cts" => Some(Language::TypeScript),
        "tsx" => Some(Language::Tsx),
        "js" | "jsx" | "mjs" | "cjs" => Some(Language::JavaScript),
        "rs" => Some(Language::Rust),
        _ => None,
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ImportSpec {
    /// Raw module specifier as written (`./foo`, `crate::bar`, `react`).
    pub spec: String,
    /// `import` | `export-from` | `require` | `dynamic-import` | `use` | `mod`
    pub kind: &'static str,
    /// Local names bound by this import (best effort, may be empty).
    pub names: Vec<String>,
    /// Precise local↔source name bindings for symbol-level resolution.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub bindings: Vec<ImportBinding>,
    /// 1-based line of the statement.
    pub line: u32,
    /// Resolved workspace-relative path, if the specifier points inside the project.
    /// `None` means external package or unresolved — never guessed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolved: Option<String>,
    /// True when this import sits inside a test scope (`#[cfg(test)]` module,
    /// `#[test]` fn, or `.test.`/`.spec.` file). Used by the SIG to derive
    /// `Tests` coverage edges. Syntactic heuristic, not a semantic guarantee.
    #[serde(default)]
    pub test_scope: bool,
}

/// One name binding introduced by an import/export-from statement.
/// `local` is the name visible from this file's perspective (the alias for
/// imports, the exported name for `export … from`); `imported` is the name in
/// the source module (`None` for default/namespace bindings).
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ImportBinding {
    pub local: String,
    /// `named` | `default` | `namespace`
    pub kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub imported: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExportItem {
    pub name: String,
    /// `named` | `default` | `star` | `declaration`
    pub kind: &'static str,
    /// For `export { a as b }`: the local name `a` that `name` (`b`) refers to.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local: Option<String>,
    pub line: u32,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SymbolItem {
    pub name: String,
    /// `function` | `class` | `interface` | `type` | `enum` | `variable` | `struct` |
    /// `trait` | `impl` | `const` | `module` etc. — grammar-derived, kept as text.
    pub kind: String,
    pub line: u32,
    /// Last line of the declaration (same as `line` for single-line items).
    /// Used to attribute references to their enclosing symbol.
    pub end_line: u32,
    /// True when the declaration is directly exported.
    pub exported: bool,
    /// Qualified display name for nested items (`Type::method`,
    /// `outer::inner`, `Class::method`). `None` for top-level declarations —
    /// `name` is then already unambiguous.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub qualified: Option<String>,
    /// True when the declaration sits inside a test scope (`#[cfg(test)]`
    /// module, `#[test]` fn, or a test file). Syntactic heuristic.
    #[serde(default)]
    pub test_scope: bool,
}

/// A syntactic identifier occurrence that may refer to a symbol.
/// Extraction is purely syntactic — whether the name actually resolves to a
/// given symbol is decided later by the index, and uncertain matches are
/// flagged rather than presented as facts.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RefItem {
    pub name: String,
    pub line: u32,
    /// `call` | `member` | `member-call` | `plain` | `type` | `path`
    pub kind: &'static str,
    /// For member refs: the object identifier when it is a plain name
    /// (enables `ns.symbol` namespace resolution). `None` otherwise.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub via: Option<String>,
    /// Approximate lexical nesting depth of this reference (0 = module top
    /// level). Used to disambiguate shadowed same-name symbols. Tree-sitter
    /// alone cannot give compiler-precise scope; treat as a hint, not a fact.
    pub scope_depth: u32,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct FileFacts {
    pub imports: Vec<ImportSpec>,
    pub exports: Vec<ExportItem>,
    pub symbols: Vec<SymbolItem>,
    /// Identifier usages found in this file (declarations excluded).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub references: Vec<RefItem>,
    /// True when any facts vec hit `MAX_ITEMS_PER_FILE` and items were dropped.
    /// Consumers must disclose partial extraction instead of implying absence.
    #[serde(default)]
    pub truncated: bool,
}

// ---------------------------------------------------------------------------
// Analysis entry point
// ---------------------------------------------------------------------------

pub fn analyze(language: Language, src: &str) -> FileFacts {
    match language {
        Language::Rust => analyze_rust(src),
        _ => analyze_js(language, src),
    }
}

fn parser_for(language: Language) -> tree_sitter::Parser {
    let mut parser = tree_sitter::Parser::new();
    let lang: tree_sitter::Language = match language {
        Language::TypeScript => tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(),
        Language::Tsx => tree_sitter_typescript::LANGUAGE_TSX.into(),
        Language::JavaScript => tree_sitter_javascript::LANGUAGE.into(),
        Language::Rust => tree_sitter_rust::LANGUAGE.into(),
    };
    // Grammar loading cannot fail for bundled languages; if it ever does the parser
    // simply yields no tree and callers get empty facts — honest degradation.
    let _ = parser.set_language(&lang);
    parser
}

fn text<'a>(node: tree_sitter::Node, src: &'a [u8]) -> &'a str {
    node.utf8_text(src).unwrap_or("")
}

fn field_text<'a>(node: tree_sitter::Node, field: &str, src: &'a [u8]) -> Option<&'a str> {
    node.child_by_field_name(field).map(|n| text(n, src))
}

fn line_of(node: tree_sitter::Node) -> u32 {
    node.start_position().row as u32 + 1
}

fn strip_quotes(s: &str) -> String {
    let s = s.trim();
    if (s.starts_with('"') && s.ends_with('"')) || (s.starts_with('\'') && s.ends_with('\'')) {
        s[1..s.len() - 1].to_string()
    } else {
        s.to_string()
    }
}

fn push_limited<T>(v: &mut Vec<T>, item: T, truncated: &mut bool) {
    if v.len() < MAX_ITEMS_PER_FILE {
        v.push(item);
    } else {
        *truncated = true;
    }
}

// ---------------------------------------------------------------------------
// JavaScript / TypeScript family
// ---------------------------------------------------------------------------

fn analyze_js(language: Language, src: &str) -> FileFacts {
    let mut facts = FileFacts::default();
    let mut parser = parser_for(language);
    let Some(tree) = parser.parse(src, None) else { return facts };
    let root = tree.root_node();
    let bytes = src.as_bytes();

    // Top-level statements are direct named children of `program`.
    // Imports/exports are only syntactically valid at top level (ESM).
    let mut cursor = root.walk();
    for stmt in root.named_children(&mut cursor) {
        match stmt.kind() {
            "import_statement" => {
                if let Some(source) = field_text(stmt, "source", bytes) {
                    let spec = strip_quotes(source);
                    if !spec.is_empty() {
                        let bindings = import_bindings(stmt, bytes);
                        push_limited(
                            &mut facts.imports,
                            ImportSpec {
                                spec,
                                kind: "import",
                                names: bindings.iter().map(|b| b.local.clone()).collect(),
                                bindings,
                                line: line_of(stmt),
                                resolved: None,
                                test_scope: false,
                            },
                            &mut facts.truncated,
                        );
                    }
                }
            }
            "export_statement" => collect_export(stmt, bytes, &mut facts),
            _ => {}
        }
    }

    // Recursive symbol extraction: class methods, nested functions, arrow
    // functions bound to variables, object methods, fields — at any depth.
    let mut scope: Vec<String> = Vec::new();
    collect_js_symbols(root, &mut scope, false, bytes, &mut facts);

    // require() and import() can appear anywhere, not just top level.
    collect_dynamic_calls(root, bytes, &mut facts);
    // Identifier usages for symbol-level analysis.
    collect_js_references(root, bytes, &mut facts);
    facts
}

/// Symbol kinds handled by `js_symbol` (declaration forms with a `name` field).
fn js_decl_kind(kind: &str) -> bool {
    matches!(
        kind,
        "function_declaration"
            | "generator_function_declaration"
            | "class_declaration"
            | "abstract_class_declaration"
            | "interface_declaration"
            | "type_alias_declaration"
            | "enum_declaration"
            | "internal_module"
            | "module"
            | "function_signature"
            | "function_signature_declaration"
    )
}

/// Name a node contributes to the qualified-name scope for its descendants.
fn js_scope_name(node: tree_sitter::Node, src: &[u8]) -> Option<String> {
    match node.kind() {
        "class_declaration"
        | "abstract_class_declaration"
        | "class"
        | "function_declaration"
        | "generator_function_declaration"
        | "function_expression"
        | "generator_function_expression"
        | "arrow_function"
        | "method_definition"
        | "method_signature"
        | "abstract_method_signature"
        | "interface_declaration"
        | "type_alias_declaration"
        | "enum_declaration"
        | "internal_module"
        | "module" => field_text(node, "name", src).map(|s| s.to_string()),
        "variable_declarator" => {
            let n = node.child_by_field_name("name")?;
            (n.kind() == "identifier").then(|| text(n, src).to_string())
        }
        _ => None,
    }
}

/// Extract a symbol from a `variable_declarator`: the bound identifier plus a
/// kind inferred from the initializer (`const f = () => {}` → function,
/// `const C = class {}` → class, otherwise variable).
fn js_declarator_symbol(node: tree_sitter::Node, src: &[u8], exported: bool) -> Option<SymbolItem> {
    let name_node = node.child_by_field_name("name")?;
    if name_node.kind() != "identifier" {
        return None; // destructuring patterns are not nameable symbols
    }
    let value = node.child_by_field_name("value");
    let kind = match value.map(|v| v.kind()) {
        Some("arrow_function") | Some("function_expression") | Some("generator_function_expression") => "function",
        Some("class") => "class",
        _ => "variable",
    };
    Some(SymbolItem {
        name: text(name_node, src).to_string(),
        kind: kind.into(),
        line: line_of(node),
        end_line: node.end_position().row as u32 + 1,
        exported,
        qualified: None,
        test_scope: false,
    })
}

/// Recursive symbol walk for the JS/TS family. `scope` holds the qualified-name
/// prefix (`Class`, `outer_fn`, `obj`); `exported` is true inside an
/// `export` declaration subtree.
fn collect_js_symbols(
    node: tree_sitter::Node,
    scope: &mut Vec<String>,
    exported: bool,
    src: &[u8],
    facts: &mut FileFacts,
) {
    let kind = node.kind();
    let child_exported = exported || kind == "export_statement";

    // --- emit a symbol for this node (qualified by the ENCLOSING scope) ---
    let mut emitted = false;
    if js_decl_kind(kind) {
        if let Some(mut sym) = js_symbol(kind, node, src, child_exported) {
            if !scope.is_empty() {
                sym.qualified = Some(format!("{}::{}", scope.join("::"), sym.name));
            }
            push_limited(&mut facts.symbols, sym, &mut facts.truncated);
            emitted = true;
        }
    }
    if !emitted {
        match kind {
            "method_definition" | "method_signature" | "abstract_method_signature" => {
                if let Some(name) = field_text(node, "name", src) {
                    if !name.is_empty() {
                        let sym = SymbolItem {
                            name: name.to_string(),
                            kind: "method".into(),
                            line: line_of(node),
                            end_line: node.end_position().row as u32 + 1,
                            exported: child_exported,
                            qualified: (!scope.is_empty())
                                .then(|| format!("{}::{name}", scope.join("::"))),
                            test_scope: false,
                        };
                        push_limited(&mut facts.symbols, sym, &mut facts.truncated);
                    }
                }
            }
            "variable_declarator" => {
                if let Some(mut sym) = js_declarator_symbol(node, src, child_exported) {
                    if !scope.is_empty() {
                        sym.qualified = Some(format!("{}::{}", scope.join("::"), sym.name));
                    }
                    push_limited(&mut facts.symbols, sym, &mut facts.truncated);
                }
            }
            "public_field_definition" | "field_definition" | "property_signature" => {
                if let Some(name) = field_text(node, "name", src) {
                    if !name.is_empty() {
                        let sym = SymbolItem {
                            name: name.to_string(),
                            kind: "field".into(),
                            line: line_of(node),
                            end_line: node.end_position().row as u32 + 1,
                            exported: child_exported,
                            qualified: (!scope.is_empty())
                                .then(|| format!("{}::{name}", scope.join("::"))),
                            test_scope: false,
                        };
                        push_limited(&mut facts.symbols, sym, &mut facts.truncated);
                    }
                }
            }
            _ => {}
        }
    }

    // --- descend with this node's name pushed onto the scope ---
    let pushed = js_scope_name(node, src);
    if let Some(n) = &pushed {
        scope.push(n.clone());
    }
    let mut cursor = node.walk();
    for child in node.named_children(&mut cursor) {
        collect_js_symbols(child, scope, child_exported, src, facts);
    }
    if pushed.is_some() {
        scope.pop();
    }
}

/// Name bindings introduced by an import statement: default import, `* as ns`,
/// and `{ a, b as c }` specifiers mapped to (local, kind, imported) triples.
fn import_bindings(stmt: tree_sitter::Node, src: &[u8]) -> Vec<ImportBinding> {
    let mut bindings = Vec::new();
    // Bindings live inside `import_clause` (default id, namespace_import,
    // named_imports); side-effect imports have no clause.
    let clause = stmt
        .named_children(&mut stmt.walk())
        .find(|n| n.kind() == "import_clause");
    let Some(clause) = clause else { return bindings };
    let mut cursor = clause.walk();
    for child in clause.named_children(&mut cursor) {
        match child.kind() {
            "identifier" => {
                // default import binding (`import foo from ...`)
                bindings.push(ImportBinding {
                    local: text(child, src).to_string(),
                    kind: "default",
                    imported: None,
                });
            }
            "namespace_import" => {
                // `* as ns`
                let mut c2 = child.walk();
                for n in child.named_children(&mut c2) {
                    if n.kind() == "identifier" {
                        bindings.push(ImportBinding {
                            local: text(n, src).to_string(),
                            kind: "namespace",
                            imported: None,
                        });
                    }
                }
            }
            "named_imports" => {
                let mut c2 = child.walk();
                for spec in child.named_children(&mut c2) {
                    if spec.kind() == "import_specifier" {
                        let imported = field_text(spec, "name", src).map(|s| s.to_string());
                        // Local alias wins over the imported name.
                        let local = field_text(spec, "alias", src)
                            .or_else(|| field_text(spec, "name", src));
                        if let Some(n) = local {
                            bindings.push(ImportBinding {
                                local: n.to_string(),
                                kind: "named",
                                imported,
                            });
                        }
                    }
                }
            }
            _ => {}
        }
    }
    bindings.truncate(64);
    bindings
}

fn collect_export(stmt: tree_sitter::Node, src: &[u8], facts: &mut FileFacts) {
    let line = line_of(stmt);
    // Re-export: `export ... from 'mod'`
    if let Some(source) = field_text(stmt, "source", src) {
        let spec = strip_quotes(source);
        if !spec.is_empty() {
            push_limited(
                &mut facts.imports,
                ImportSpec {
                    spec,
                    kind: "export-from",
                    names: Vec::new(),
                    bindings: export_from_bindings(stmt, src),
                    line,
                    resolved: None,
                    test_scope: false,
                },
                &mut facts.truncated,
            );
        }
        // `export * from 'mod'` has no clause; `export { a } from` does.
        let has_clause = stmt
            .named_children(&mut stmt.walk())
            .any(|n| n.kind() == "export_clause" || n.kind() == "namespace_export");
        if !has_clause {
            push_limited(
                &mut facts.exports,
                ExportItem { name: "*".into(), kind: "star", local: None, line },
                &mut facts.truncated,
            );
        }
    }

    // Local declaration: `export function f() {}`, `export const x = 1`,
    // `export default function ...`, `export interface I {}` etc.
    // Symbol nodes themselves are emitted by the recursive `collect_js_symbols`
    // pass; this function only records the export surface.
    let decl = stmt.child_by_field_name("declaration");
    // `default` is an anonymous keyword, not a named child — detect via text.
    let is_default = text(stmt, src).trim_start().starts_with("export default");

    if let Some(d) = decl {
        if let Some(sym) = js_symbol(d.kind(), d, src, true) {
            let name = sym.name.clone();
            if !is_default {
                push_limited(
                    &mut facts.exports,
                    ExportItem {
                        name,
                        kind: "declaration",
                        local: None,
                        line,
                    },
                    &mut facts.truncated,
                );
            } else {
                push_limited(
                    &mut facts.exports,
                    ExportItem {
                        name: "default".into(),
                        kind: "default",
                        // `export default function foo` → local name `foo`.
                        local: if name.is_empty() { None } else { Some(name) },
                        line,
                    },
                    &mut facts.truncated,
                );
            }
        } else if d.kind() == "lexical_declaration" {
            // `export const a = 1, b = 2`
            for (name, _end) in lexical_names(d, src) {
                push_limited(
                    &mut facts.exports,
                    ExportItem { name, kind: "declaration", local: None, line },
                    &mut facts.truncated,
                );
            }
        }
    }

    // `export default <anonymous or expression>` has no declarable name —
    // still record the default export so importers can resolve it.
    if is_default
        && !facts
            .exports
            .iter()
            .any(|e| e.name == "default" && e.line == line)
    {
        push_limited(
            &mut facts.exports,
            ExportItem { name: "default".into(), kind: "default", local: None, line },
            &mut facts.truncated,
        );
    }

    // `export { a, b as c }` clause (no `from`): record exported names.
    // With `from` this was already handled as re-export bindings above; the
    // export items are still recorded so the file advertises those names —
    // but `local` stays None there since nothing is bound locally.
    let has_source = field_text(stmt, "source", src).is_some();
    let mut cursor = stmt.walk();
    for child in stmt.named_children(&mut cursor) {
        if child.kind() == "export_clause" {
            let mut c2 = child.walk();
            for spec in child.named_children(&mut c2) {
                if spec.kind() == "export_specifier" {
                    // exported name = alias if present else name;
                    // `local` keeps the source-side name for alias tracking.
                    let local_name = field_text(spec, "name", src).unwrap_or("").to_string();
                    let exported = field_text(spec, "alias", src)
                        .map(|s| s.to_string())
                        .unwrap_or_else(|| local_name.clone());
                    if !exported.is_empty() {
                        let local = if !has_source
                            && local_name != exported
                            && !local_name.is_empty()
                        {
                            Some(local_name)
                        } else {
                            None
                        };
                        push_limited(
                            &mut facts.exports,
                            ExportItem {
                                name: exported,
                                kind: "named",
                                local,
                                line,
                            },
                            &mut facts.truncated,
                        );
                    }
                }
            }
        }
        if child.kind() == "namespace_export" {
            // `export * as ns from 'mod'`
            let mut c2 = child.walk();
            for n in child.named_children(&mut c2) {
                if n.kind() == "identifier" {
                    push_limited(
                        &mut facts.exports,
                        ExportItem {
                            name: text(n, src).into(),
                            kind: "named",
                            local: None,
                            line,
                        },
                        &mut facts.truncated,
                    );
                }
            }
        }
    }
}

/// Bindings for `export { a as b, c } from 'mod'` / `export * as ns from 'mod'`.
/// `local` = name this file exports; `imported` = name in the source module.
fn export_from_bindings(stmt: tree_sitter::Node, src: &[u8]) -> Vec<ImportBinding> {
    let mut bindings = Vec::new();
    let mut cursor = stmt.walk();
    for child in stmt.named_children(&mut cursor) {
        match child.kind() {
            "export_clause" => {
                let mut c2 = child.walk();
                for spec in child.named_children(&mut c2) {
                    if spec.kind() == "export_specifier" {
                        let imported = field_text(spec, "name", src).map(|s| s.to_string());
                        let local = field_text(spec, "alias", src)
                            .map(|s| s.to_string())
                            .or_else(|| imported.clone());
                        if let Some(l) = local {
                            bindings.push(ImportBinding {
                                local: l,
                                kind: "named",
                                imported,
                            });
                        }
                    }
                }
            }
            "namespace_export" => {
                let mut c2 = child.walk();
                for n in child.named_children(&mut c2) {
                    if n.kind() == "identifier" {
                        bindings.push(ImportBinding {
                            local: text(n, src).to_string(),
                            kind: "namespace",
                            imported: None,
                        });
                    }
                }
            }
            _ => {}
        }
    }
    bindings.truncate(64);
    bindings
}

fn js_symbol(
    kind: &str,
    node: tree_sitter::Node,
    src: &[u8],
    exported: bool,
) -> Option<SymbolItem> {
    let sym_kind = match kind {
        "function_declaration" | "generator_function_declaration" | "function_signature" | "function_signature_declaration" => "function",
        "class_declaration" | "abstract_class_declaration" => "class",
        "interface_declaration" => "interface",
        "type_alias_declaration" => "type",
        "enum_declaration" => "enum",
        "internal_module" | "module" => "module",
        _ => return None,
    };
    let name = field_text(node, "name", src)
        .map(|s| s.to_string())
        .or_else(|| {
            // Some declarations nest the identifier directly.
            let mut c = node.walk();
            let found = node
                .named_children(&mut c)
                .find(|n| n.kind() == "type_identifier" || n.kind() == "identifier")
                .map(|n| text(n, src).to_string());
            found
        })?;
    if name.is_empty() {
        return None;
    }
    Some(SymbolItem {
        name,
        kind: sym_kind.into(),
        line: line_of(node),
        end_line: node.end_position().row as u32 + 1,
        exported,
        qualified: None,
        test_scope: false,
    })
}

fn lexical_names(decl: tree_sitter::Node, src: &[u8]) -> Vec<(String, u32)> {
    let mut names = Vec::new();
    let mut cursor = decl.walk();
    for child in decl.named_children(&mut cursor) {
        if child.kind() == "variable_declarator" {
            if let Some(n) = child.child_by_field_name("name") {
                if n.kind() == "identifier" {
                    names.push((text(n, src).to_string(), child.end_position().row as u32 + 1));
                } else {
                    // destructuring — record the pattern text, truncated
                    let t = text(n, src);
                    if !t.is_empty() && t.len() <= 80 {
                        names.push((format!("{t} (destructured)"), child.end_position().row as u32 + 1));
                    }
                }
            }
        }
    }
    names
}

/// Find `require('x')` and `import('x')` call expressions anywhere in the tree.
fn collect_dynamic_calls(
    node: tree_sitter::Node,
    src: &[u8],
    facts: &mut FileFacts,
) {
    if node.kind() == "call_expression" {
        if let Some(func) = node.child_by_field_name("function") {
            let fname = text(func, src);
            let kind = if fname == "require" {
                Some("require")
            } else if func.kind() == "import" {
                Some("dynamic-import")
            } else {
                None
            };
            if let Some(kind) = kind {
                // First argument is the module specifier.
                let mut cursor = node.walk();
                let args = node
                    .named_children(&mut cursor)
                    .find(|n| n.kind() == "arguments");
                if let Some(args) = args {
                    let mut ac = args.walk();
                    let first = args.named_children(&mut ac).next();
                    if let Some(first) = first {
                        let spec_node = if first.kind() == "string" || first.kind() == "template_string" {
                            first
                        } else {
                            first
                        };
                        let spec = strip_quotes(text(spec_node, src));
                        if !spec.is_empty() {
                            push_limited(
                                &mut facts.imports,
                                ImportSpec {
                                    spec,
                                    kind: match kind {
                                        "require" => "require",
                                        _ => "dynamic-import",
                                    },
                                    names: Vec::new(),
                                    bindings: Vec::new(),
                                    line: line_of(node),
                                    resolved: None,
                                    test_scope: false,
                                },
                                &mut facts.truncated,
                            );
                        }
                    }
                }
            }
        }
    }
    let mut cursor = node.walk();
    for child in node.named_children(&mut cursor) {
        collect_dynamic_calls(child, src, facts);
    }
}

// ---------------------------------------------------------------------------
// Rust
// ---------------------------------------------------------------------------

/// Scope context for the recursive Rust item walk. `qual` accumulates the
/// display names of enclosing modules, functions and type contexts so nested
/// items get stable qualified names (`tests::SharedType::method`).
#[derive(Clone)]
struct RustScope {
    /// Qualified-name segments (module names, fn names, impl self-types).
    qual: Vec<String>,
    /// True when the innermost enclosing scope is an impl/trait body — items
    /// directly inside are methods/associated items, not free functions.
    in_type: bool,
    /// Inside a test scope (`#[cfg(test)]` module, `#[test]`-annotated item,
    /// or a `tests`/`test` inline module).
    test_scope: bool,
}

/// True when an attribute's text marks a test scope: `#[test]`,
/// `#[tokio::test]`, `#[test_case]`, `#[cfg(test)]`, `#[cfg(all(test, ...))]`.
/// In tree-sitter-rust, `attribute_item` nodes are SIBLINGS preceding the item
/// they annotate — the parent walk folds them into the next child's scope.
fn rust_attr_is_test(attr_text: &str) -> bool {
    attr_text.contains("#[test") || attr_text.contains("::test") || attr_text.contains("(test")
}

/// `pub` / `pub(crate)` visibility modifier as a direct child.
fn rust_is_pub(node: tree_sitter::Node) -> bool {
    node.named_children(&mut node.walk())
        .any(|n| n.kind() == "visibility_modifier")
}

/// Self type name for an `impl` block, generics stripped (`Foo<T>` → `Foo`).
fn rust_impl_self_name(node: tree_sitter::Node, src: &[u8]) -> Option<String> {
    let t = field_text(node, "type", src)?.trim();
    let name = t.split('<').next().unwrap_or(t).trim();
    if name.is_empty() {
        None
    } else {
        Some(name.to_string())
    }
}

/// Emit the `use`/`export-from` import specs for one `use_declaration`,
/// preserving the old top-level behaviour (`pub use` → parallel re-export).
fn emit_rust_use(node: tree_sitter::Node, test_scope: bool, src: &[u8], facts: &mut FileFacts) {
    let spec = rust_use_spec(node, src);
    if spec.is_empty() {
        return;
    }
    let bindings = rust_use_bindings(node, src);
    let is_pub = rust_is_pub(node);
    push_limited(
        &mut facts.imports,
        ImportSpec {
            spec: spec.clone(),
            kind: "use",
            names: bindings.iter().map(|b| b.local.clone()).collect(),
            bindings: bindings.clone(),
            line: line_of(node),
            resolved: None,
            test_scope,
        },
        &mut facts.truncated,
    );
    if is_pub {
        push_limited(
            &mut facts.imports,
            ImportSpec {
                spec,
                kind: "export-from",
                names: Vec::new(),
                bindings,
                line: line_of(node),
                resolved: None,
                test_scope,
            },
            &mut facts.truncated,
        );
    }
}

/// `mod foo;` (no body) declares a file module — a real dependency edge to
/// `foo.rs` / `foo/mod.rs`. `#[path = "..."]` overrides the default location.
fn emit_rust_mod_decl(node: tree_sitter::Node, src: &[u8], facts: &mut FileFacts) {
    let name = field_text(node, "name", src).map(|n| n.to_string());
    let spec = mod_path_attr(node, src)
        .or_else(|| name.as_deref().map(|n| format!("self::{n}")));
    let Some(spec) = spec.filter(|s| !s.is_empty()) else { return };
    let local = name.unwrap_or_default();
    push_limited(
        &mut facts.imports,
        ImportSpec {
            spec,
            kind: "mod",
            names: if local.is_empty() { Vec::new() } else { vec![local.clone()] },
            bindings: if local.is_empty() {
                Vec::new()
            } else {
                vec![ImportBinding { local: local.clone(), kind: "namespace", imported: None }]
            },
            line: line_of(node),
            resolved: None,
            test_scope: false,
        },
        &mut facts.truncated,
    );
}

/// Qualified path used in expression/type position (`wonder_core::now_ms()`,
/// `crate::foo::bar`, `self::x::Y`). Emitted as a `path` import spec so the
/// normal resolver can turn workspace-reachable paths into dependency edges;
/// unresolvable paths are ignored downstream (they are not "local-looking").
fn emit_rust_path_import(
    node: tree_sitter::Node,
    test_scope: bool,
    src: &[u8],
    facts: &mut FileFacts,
    seen: &mut HashSet<String>,
) {
    let raw = text(node, src);
    // Normalise whitespace around `::`; reject segments that are not plain
    // identifiers (turbofish `::<T>`, literals, ...).
    let spec = raw
        .split("::")
        .map(str::trim)
        .collect::<Vec<_>>()
        .join("::");
    if spec.len() > 256 || spec.split("::").count() < 2 {
        return;
    }
    let valid = spec
        .split("::")
        .all(|seg| !seg.is_empty() && seg.chars().all(|c| c.is_alphanumeric() || c == '_'));
    if !valid || !seen.insert(spec.clone()) {
        return;
    }
    push_limited(
        &mut facts.imports,
        ImportSpec {
            spec,
            kind: "path",
            names: Vec::new(),
            bindings: Vec::new(),
            line: line_of(node),
            resolved: None,
            test_scope,
        },
        &mut facts.truncated,
    );
}

/// Recursive item walk over the whole Rust syntax tree. Handles declarations
/// at any depth: impl/trait methods, inline-module contents, nested functions,
/// scoped `use`s, `mod foo;` declarations and qualified paths.
fn walk_rust_items(
    node: tree_sitter::Node,
    scope: &RustScope,
    src: &[u8],
    facts: &mut FileFacts,
    path_seen: &mut HashSet<String>,
) {
    let kind = node.kind();
    match kind {
        // `use` trees contain no items; returning early also prevents their
        // inner paths from being double-counted as `path` imports.
        "use_declaration" => {
            emit_rust_use(node, scope.test_scope, src, facts);
            return;
        }
        // Outermost node of a `::` chain only — inner segments would duplicate.
        "scoped_identifier" | "scoped_type_identifier" => {
            let pk = node.parent().map(|p| p.kind()).unwrap_or("");
            if pk != "scoped_identifier" && pk != "scoped_type_identifier" {
                emit_rust_path_import(node, scope.test_scope, src, facts, path_seen);
            }
            return;
        }
        // Macro bodies are token trees — items inside are not reliably
        // attributable. Documented limitation, not silently parsed.
        "macro_invocation" => return,
        _ => {}
    }

    // --- symbol extraction for item nodes ---
    if matches!(
        kind,
        "function_item"
            | "function_signature_item"
            | "struct_item"
            | "enum_item"
            | "trait_item"
            | "type_item"
            | "const_item"
            | "static_item"
            | "mod_item"
            | "impl_item"
    ) {
        if let Some(mut sym) = rust_symbol(kind, node, src, rust_is_pub(node)) {
            // Direct children of impl/trait bodies are methods/associated
            // items rather than free functions.
            if scope.in_type
                && matches!(sym.kind.as_str(), "function" | "const" | "static")
            {
                if sym.kind == "function" {
                    sym.kind = "method".into();
                }
            }
            if !scope.qual.is_empty() {
                sym.qualified = Some(format!("{}::{}", scope.qual.join("::"), sym.name));
            }
            sym.test_scope = scope.test_scope
                || (kind == "mod_item" && matches!(sym.name.as_str(), "test" | "tests"));
            push_limited(&mut facts.symbols, sym, &mut facts.truncated);
        }
    }

    // --- child scope + recursion control ---
    let mut child = scope.clone();
    match kind {
        "mod_item" => {
            let has_body = node.child_by_field_name("body").is_some();
            if !has_body {
                emit_rust_mod_decl(node, src, facts);
                return; // no body → nothing to recurse into
            }
            let name = field_text(node, "name", src).unwrap_or("").to_string();
            child.qual.push(if name.is_empty() { "mod".into() } else { name });
            child.in_type = false;
            // `scope.test_scope` already includes a preceding `#[cfg(test)]`
            // attribute (folded in by the parent loop); the module NAME
            // `tests`/`test` is also a test scope by convention.
            child.test_scope = scope.test_scope
                || matches!(child.qual.last().map(String::as_str), Some("test") | Some("tests"));
        }
        "impl_item" => {
            child.qual.push(rust_impl_self_name(node, src).unwrap_or_else(|| "impl".into()));
            child.in_type = true;
        }
        "trait_item" => {
            let name = field_text(node, "name", src).unwrap_or("").to_string();
            child.qual.push(if name.is_empty() { "trait".into() } else { name });
            child.in_type = true;
        }
        "function_item" | "function_signature_item" => {
            let name = field_text(node, "name", src).unwrap_or("").to_string();
            if !name.is_empty() {
                child.qual.push(name);
            }
            child.in_type = false;
            // `scope.test_scope` already includes a preceding `#[test]` attr.
        }
        _ => {}
    }

    // Attributes are siblings that precede the item they annotate; a pending
    // test attribute applies to the next non-attribute child and everything
    // inside it.
    let mut pending_test = false;
    let mut cursor = node.walk();
    for c in node.named_children(&mut cursor) {
        if c.kind() == "attribute_item" {
            if rust_attr_is_test(text(c, src)) {
                pending_test = true;
            }
            continue;
        }
        let mut cs = child.clone();
        if pending_test {
            cs.test_scope = true;
            pending_test = false;
        }
        walk_rust_items(c, &cs, src, facts, path_seen);
    }
}

fn analyze_rust(src: &str) -> FileFacts {
    let mut facts = FileFacts::default();
    let mut parser = parser_for(Language::Rust);
    let Some(tree) = parser.parse(src, None) else { return facts };
    let root = tree.root_node();
    let bytes = src.as_bytes();

    let scope = RustScope { qual: Vec::new(), in_type: false, test_scope: false };
    let mut path_seen: HashSet<String> = HashSet::new();
    walk_rust_items(root, &scope, bytes, &mut facts, &mut path_seen);

    // `pub` items are the crate's public surface — record them as exports.
    // Only top-level items are crate exports; the recursive walk above has
    // already emitted every symbol (with `exported` set from `pub`).
    let mut cursor = root.walk();
    for stmt in root.named_children(&mut cursor) {
        if !matches!(stmt.kind(), "function_item" | "struct_item" | "enum_item" | "trait_item" | "type_item" | "const_item" | "static_item" | "mod_item") {
            continue;
        }
        if !rust_is_pub(stmt) {
            continue;
        }
        if let Some(sym) = rust_symbol(stmt.kind(), stmt, bytes, true) {
            let name = sym.name.clone();
            let line = sym.line;
            let kind = if sym.kind == "module" { "module" } else { "declaration" };
            // Mark the matching symbol node exported (defensive — the walk
            // already sets it, but keep parity with the old behaviour).
            if let Some(existing) = facts.symbols.iter_mut().find(|s| s.name == name && s.line == line) {
                existing.exported = true;
            }
            push_limited(
                &mut facts.exports,
                ExportItem { name, kind, local: None, line },
                &mut facts.truncated,
            );
        }
    }
    collect_rust_references(root, bytes, &mut facts);
    facts
}

/// Extract the module path from `use a::b::{c, d};` → `a::b` plus leaf names.
fn rust_use_spec(stmt: tree_sitter::Node, src: &[u8]) -> String {
    let raw = text(stmt, src).trim().trim_end_matches(';').trim();
    // Strip optional visibility (`pub`, `pub(crate)`) then `use`.
    let raw = raw
        .strip_prefix("pub")
        .map(|r| r.trim_start())
        .unwrap_or(raw);
    let raw = raw.strip_prefix("use").unwrap_or(raw).trim();
    // Cut at the first `{` — the brace list contains item names, not path.
    let path = raw.split('{').next().unwrap_or(raw).trim();
    // `use foo::{self}` edge: path may end with `::`
    path.trim_end_matches("::").to_string()
}

/// Local↔source bindings for a Rust `use` declaration.
/// `use a::b::{c, d as e}` → named bindings c→c, e→d (imported leaf name).
/// `use a::b::C` → named binding C→C. `use a::b::*` → glob (unresolvable per-name).
fn rust_use_bindings(stmt: tree_sitter::Node, src: &[u8]) -> Vec<ImportBinding> {
    let raw = text(stmt, src);
    let mut bindings = Vec::new();
    let path_prefix = rust_use_spec(stmt, src);
    let last_seg = path_prefix.rsplit("::").next().unwrap_or("").to_string();
    let push = |bindings: &mut Vec<ImportBinding>, imported: String, local: String| {
        if !local.is_empty() && local.len() <= 64 && !imported.is_empty() {
            bindings.push(ImportBinding { local, kind: "named", imported: Some(imported) });
        }
    };
    if let Some(start) = raw.find('{') {
        if let Some(end) = raw.rfind('}') {
            for part in raw[start + 1..end].split(',') {
                let p = part.trim();
                if p.is_empty() {
                    continue;
                }
                if p == "self" {
                    // `use a::b::{self}` binds `b` itself
                    push(&mut bindings, last_seg.clone(), last_seg.clone());
                    continue;
                }
                if p == "*" {
                    bindings.push(ImportBinding { local: "*".into(), kind: "glob", imported: None });
                    continue;
                }
                // `x as y` → imported x, local y; `x::y` → leaf is the name
                let (imported_raw, local_raw) = match p.split_once(" as ") {
                    Some((i, l)) => (i.trim(), l.trim()),
                    None => (p, p),
                };
                let imported = imported_raw.rsplit("::").next().unwrap_or(imported_raw).trim().to_string();
                let local = local_raw.rsplit("::").next().unwrap_or(local_raw).trim().to_string();
                push(&mut bindings, imported, local);
            }
        }
    } else {
        // `use a::b::C;` → last segment is the imported name
        if let Some(last) = raw.trim_end_matches(';').rsplit("::").next() {
            let last = last.trim();
            if !last.is_empty() && last != "use" && last.len() <= 64 {
                push(&mut bindings, last.to_string(), last.to_string());
            }
        }
    }
    bindings.truncate(64);
    bindings
}

fn rust_symbol(
    kind: &str,
    node: tree_sitter::Node,
    src: &[u8],
    exported: bool,
) -> Option<SymbolItem> {
    let sym_kind = match kind {
        "function_item" | "function_signature_item" => "function",
        "struct_item" => "struct",
        "enum_item" => "enum",
        "trait_item" => "trait",
        "type_item" => "type",
        "const_item" => "const",
        "static_item" => "static",
        "mod_item" => "module",
        "impl_item" => "impl",
        _ => return None,
    };
    let name = if kind == "impl_item" {
        // impl blocks have no name; record the implemented type.
        field_text(node, "type", src)
            .map(|s| format!("impl {s}"))
            .unwrap_or_default()
    } else {
        field_text(node, "name", src)
            .map(|s| s.to_string())
            .or_else(|| {
                let mut c = node.walk();
                let found = node
                    .named_children(&mut c)
                    .find(|n| n.kind() == "identifier" || n.kind() == "type_identifier")
                    .map(|n| text(n, src).to_string());
                found
            })?
    };
    if name.is_empty() {
        return None;
    }
    Some(SymbolItem {
        name,
        kind: sym_kind.into(),
        line: line_of(node),
        end_line: node.end_position().row as u32 + 1,
        exported,
        qualified: None,
        test_scope: false,
    })
}

// ---------------------------------------------------------------------------
// Module resolution (JS/TS family)
// ---------------------------------------------------------------------------

/// Candidate extensions tried when resolving `./foo`.
const TS_EXTS: &[&str] = &["ts", "tsx", "js", "jsx", "mts", "cts", "d.ts"];
/// Extensions tried for directory imports (`./dir` → `./dir/index.ts`).
const INDEX_EXTS: &[&str] = &["ts", "tsx", "js", "jsx"];

/// Resolve a JS/TS module specifier to a workspace-relative file path.
/// `exists` checks whether a candidate rel path is a known file.
/// Returns `None` for bare specifiers (external packages) and unresolved paths.
pub fn resolve_js_module(spec: &str, from_rel: &str, exists: &dyn Fn(&str) -> bool) -> Option<String> {
    if !spec.starts_with('.') {
        return None; // bare specifier → external package
    }
    let dir = parent_dir(from_rel);
    let joined = normalize_rel(&format!("{dir}/{spec}"));
    if joined.is_empty() || joined.starts_with("..") {
        return None;
    }
    // Direct file with explicit extension
    if has_known_ext(&joined) {
        // TS allows `./foo.js` to mean `./foo.ts`
        for cand in js_variants(&joined) {
            if exists(&cand) {
                return Some(cand);
            }
        }
        return None;
    }
    for ext in TS_EXTS {
        let cand = format!("{joined}.{ext}");
        if exists(&cand) {
            return Some(cand);
        }
    }
    for ext in INDEX_EXTS {
        let cand = format!("{joined}/index.{ext}");
        if exists(&cand) {
            return Some(cand);
        }
    }
    None
}

fn parent_dir(rel: &str) -> &str {
    match rel.rfind('/') {
        Some(i) => &rel[..i],
        None => "",
    }
}

/// Normalize `a/./b`, `a/../b`, duplicate slashes. Returns "" if escapes root.
pub(crate) fn normalize_rel(path: &str) -> String {
    let mut parts: Vec<&str> = Vec::new();
    for seg in path.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                if parts.pop().is_none() {
                    return String::new(); // escapes root — but keep marker
                }
            }
            s => parts.push(s),
        }
    }
    parts.join("/")
}

/// True when `rel` has a known source/config extension.
pub(crate) fn has_known_ext(rel: &str) -> bool {
    TS_EXTS.iter().any(|e| rel.ends_with(&format!(".{e}")))
        || rel.ends_with(".json")
}

/// For a specifier with an explicit `.js`/`.jsx`/`.mjs`/`.cjs` extension, also try the
/// TypeScript equivalents (`./foo.js` → `./foo.ts`, `./foo.tsx`).
fn js_variants(path: &str) -> Vec<String> {
    let mut out = vec![path.to_string()];
    for (from, tos) in [
        (".jsx", &[".tsx"][..]),
        (".js", &[".ts", ".tsx"][..]),
        (".mjs", &[".mts"][..]),
        (".cjs", &[".cts"][..]),
    ] {
        if let Some(base) = path.strip_suffix(from) {
            for to in tos {
                out.push(format!("{base}{to}"));
            }
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Module resolution (Rust `use` declarations)
// ---------------------------------------------------------------------------

/// Extract the path from a `#[path = "..."]` attribute on a `mod_item`, if present.
/// Searches the source text immediately before the mod_item (tree-sitter may place
/// attributes outside the mod_item node range). Returns the raw path string
/// (e.g. `custom.rs` or `./dir/mod2.rs`), unescaped.
fn mod_path_attr(stmt: tree_sitter::Node, src: &[u8]) -> Option<String> {
    let start = stmt.start_byte();
    let before = std::str::from_utf8(&src[..start]).ok()?;
    let attr_start = before.rfind("#[path")?;
    let attr = &before[attr_start..];
    let mut depth = 0u32;
    let attr_end = attr.chars().position(|c| {
        match c {
            '[' => { depth += 1; false }
            ']' => { if depth > 0 { depth -= 1; } depth == 0 }
            _ => false,
        }
    })?;
    let attr_text = &attr[..=attr_end];
    let eq = attr_text.find('=')?;
    let after_eq = &attr_text[eq + 1..];
    let trimmed = after_eq.trim_start();
    let quote = trimmed.chars().next()?;
    if quote != '"' && quote != '\'' {
        return None;
    }
    let end = trimmed[1..].find(quote)?;
    Some(trimmed[1..=end].to_string())
}

/// Resolve a Rust `use` path to a workspace-relative file, best effort.
///
/// `crate::a::b` → looks under the crate root (`src/` when it contains
/// `lib.rs`/`main.rs`, else workspace root). `self::`/`super::` are resolved
/// relative to `from_rel` using Rust module-file conventions. Bare paths
/// (`use serde::...`) are external crates → `None`.
///
/// This is intentionally conservative: when the layout is ambiguous the
/// result is `None` (shown as unresolved) rather than a wrong guess.
pub fn resolve_rust_use(spec: &str, from_rel: &str, exists: &dyn Fn(&str) -> bool) -> Option<String> {
    let path = spec.split('{').next().unwrap_or(spec).trim().trim_end_matches("::");
    if path.is_empty() {
        return None;
    }

    // `#[path = "..."]` style: a file path relative to `from_rel`'s directory.
    if path.contains('/') || path.ends_with(".rs") {
        let dir = parent_dir(from_rel);
        let joined = normalize_rel(&format!("{dir}/{path}"));
        if joined.is_empty() || joined.starts_with("..") {
            return None;
        }
        if exists(&joined) {
            return Some(joined);
        }
        return None;
    }

    enum Base {
        CrateRoot,
        Dir(String), // absolute-ish rel dir for self::/super:: resolution
    }
    let (base, rest) = if let Some(r) = path.strip_prefix("crate::") {
        (Base::CrateRoot, r)
    } else if let Some(r) = path.strip_prefix("self::") {
        (Base::Dir(self_module_dir(from_rel)), r)
    } else if let Some(r) = path.strip_prefix("super::") {
        let sup = super_module_dir(from_rel)?;
        (Base::Dir(sup), r)
    } else {
        return None; // extern crate or 2015-style — treat as external
    };

    let segs: Vec<&str> = rest.split("::").filter(|s| !s.is_empty()).collect();
    if segs.is_empty() {
        return None;
    }
    // Nested qualifiers (`super::super::x`, `self::crate::y`) are not
    // supported — bail rather than risk a wrong fallback edge.
    if matches!(segs.first(), Some(&"super" | &"self" | &"crate")) {
        return None;
    }

    let roots: Vec<String> = match base {
        Base::CrateRoot => {
            // Crate root candidates, most specific first: the `src` dir
            // containing `from_rel` (handles `crates/<name>/src/…` layouts),
            // then a top-level `src`, then the workspace root.
            let mut v: Vec<String> = Vec::new();
            if let Some(d) = crate_root_dir(from_rel) {
                v.push(d);
            }
            v.push("src".to_string());
            v.push(String::new()); // crate root = workspace root
            v.dedup();
            v
        }
        Base::Dir(d) => vec![d],
    };

    // `a::b::c` is ambiguous: `c` may be a module file (a/b/c.rs) or an item
    // inside module file `a/b.rs`. Try the longest module path first, then
    // progressively drop trailing segments (they become items of the file
    // module). First existing candidate wins — a real file dependency either way.
    for root in roots {
        let prefix = if root.is_empty() { String::new() } else { format!("{root}/") };
        for take in (1..=segs.len()).rev() {
            let joined = format!("{prefix}{}", segs[..take].join("/"));
            for cand in [format!("{joined}.rs"), format!("{joined}/mod.rs")] {
                if exists(&cand) {
                    return Some(cand);
                }
            }
        }
        // Fallback: the last segment may name an item (fn/struct/const) inside
        // the base module itself rather than a submodule — e.g. `use super::foo`
        // or `use super::*` where `foo`/`*` lives in the parent module file.
        // The module file for dir `root` is `{root}.rs` or `{root}/mod.rs`;
        // `{root}/lib.rs`/`{root}/main.rs` covers crate-root dirs such as
        // `crates/<name>/src`. For the workspace root it is `lib.rs`/`main.rs`.
        let module_files: Vec<String> = if root.is_empty() {
            vec!["lib.rs".to_string(), "main.rs".to_string()]
        } else {
            vec![
                format!("{root}.rs"),
                format!("{root}/mod.rs"),
                format!("{root}/lib.rs"),
                format!("{root}/main.rs"),
            ]
        };
        for cand in module_files {
            if exists(&cand) {
                return Some(cand);
            }
        }
    }
    None
}

/// The `src` directory that acts as `from_rel`'s crate root, if detectable:
/// `src/…` → `src`; `crates/<name>/src/…` → `crates/<name>/src`.
fn crate_root_dir(from_rel: &str) -> Option<String> {
    if from_rel.starts_with("src/") {
        return Some("src".to_string());
    }
    let idx = from_rel.find("/src/")?;
    Some(from_rel[..idx + 4].to_string())
}

/// Directory that `self::` inside `from_rel` refers to.
/// `src/foo.rs` → `src/foo`; `src/foo/mod.rs` → `src/foo`; `src/lib.rs` → `src`.
fn self_module_dir(from_rel: &str) -> String {
    let dir = parent_dir(from_rel).to_string();
    let file = from_rel.rsplit('/').next().unwrap_or(from_rel);
    if file == "mod.rs" || file == "lib.rs" || file == "main.rs" {
        dir
    } else {
        let stem = file.strip_suffix(".rs").unwrap_or(file);
        if dir.is_empty() { stem.to_string() } else { format!("{dir}/{stem}") }
    }
}

/// Directory that `super::` inside `from_rel` refers to.
fn super_module_dir(from_rel: &str) -> Option<String> {
    let dir = parent_dir(from_rel);
    let file = from_rel.rsplit('/').next().unwrap_or(from_rel);
    if file == "mod.rs" {
        // super of `a/b/mod.rs` is module `a` → dir `a`
        let parent = parent_dir(dir);
        if parent.is_empty() && dir.is_empty() {
            None
        } else {
            Some(parent.to_string())
        }
    } else if file == "lib.rs" || file == "main.rs" {
        None // crate root has no super
    } else {
        // super of `src/foo/bar.rs` is module `foo` → dir `src/foo`
        Some(parent_dir(&self_module_dir(from_rel)).to_string())
    }
}

// ---------------------------------------------------------------------------
// Code index: per-file facts + reverse dependency index
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct StoredFacts {
    facts: FileFacts,
    /// Resolved rel paths this file imports (subset of imports[].resolved).
    resolved_imports: Vec<String>,
    /// (size, mtime) signature the facts were parsed from — used to skip reparsing.
    signature: (u64, u64),
    /// Grammar used — needed to re-resolve specs without reparsing.
    lang: Language,
}

/// Diagnostics counters for the cached `UsageIndex`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageIndexDiagnostics {
    pub full_usage_rebuilds: u64,
    pub incremental_usage_updates: u64,
}

/// In-memory index of analysed files. Owned by the engine; single-threaded.
#[derive(Debug, Default)]
pub struct CodeIndex {
    files: HashMap<String, StoredFacts>,
    /// resolved target rel -> rels that import it
    dependents: HashMap<String, HashSet<String>>,
    /// Cached symbol-usage index. Built once, reused for subsequent queries,
    /// refreshed incrementally when files change. `None` until first build.
    usage_index: Option<UsageIndex>,
    /// True when any file's facts/edges have changed since the usage index
    /// was last built. When set, the next usage/impact query rebuilds.
    usage_index_dirty: bool,
    /// Number of full `UsageIndex` rebuilds performed (fallback/recovery or
    /// first build). Incremental per-file updates leave this unchanged.
    full_usage_rebuilds: u64,
    /// Number of per-file incremental updates applied to the cached index.
    incremental_usage_updates: u64,
    /// Active semantic backend for building the usage index. Tree-sitter by
    /// default; an optional LSP adapter can be swapped in later.
    backend: TreeSitterBackend,
}

/// Resolve one import specifier. Rust test-scope correction: `use super::…`
/// inside a `#[cfg(test)]` module refers to the file's own module (the file
/// itself or its child modules), not the parent module — so `self::`
/// (own-module) semantics are tried first, then the literal spec.
fn resolve_import_spec(
    imp: &ImportSpec,
    lang: Language,
    resolve: &dyn Fn(&str) -> Option<String>,
) -> Option<String> {
    if lang == Language::Rust && imp.test_scope {
        if let Some(rest) = imp.spec.strip_prefix("super::") {
            if let Some(r) = resolve(&format!("self::{rest}")) {
                return Some(r);
            }
        }
    }
    resolve(&imp.spec)
}

impl CodeIndex {
    /// Insert or replace facts for `rel`, recomputing its dependency edges.
    /// `resolve` maps a raw specifier to an optional workspace rel path.
    /// `signature` is the (size, mtime) the facts were parsed from.
    pub fn upsert(
        &mut self,
        rel: &str,
        lang: Language,
        facts: FileFacts,
        signature: (u64, u64),
        resolve: &dyn Fn(&str) -> Option<String>,
    ) {
        self.remove_edges_for(rel);
        let mut resolved_imports = Vec::new();
        let mut facts = facts;
        for imp in &mut facts.imports {
            imp.resolved = resolve_import_spec(imp, lang, resolve);
            if let Some(r) = &imp.resolved {
                if r != rel {
                    resolved_imports.push(r.clone());
                }
            }
        }
        resolved_imports.sort();
        resolved_imports.dedup();
        for target in &resolved_imports {
            self.dependents.entry(target.clone()).or_default().insert(rel.to_string());
        }
        self.files.insert(
            rel.to_string(),
            StoredFacts { facts, resolved_imports, signature, lang },
        );
        // Update the cached usage index incrementally (or fall back to a full
        // rebuild when no index exists yet or the backend cannot do per-file).
        self.update_usage_index_for_file(rel);
    }

    /// Rebuild the cached `UsageIndex` from current facts if it is dirty.
    fn refresh_usage_index_if_dirty(&mut self) {
        if !self.usage_index_dirty {
            return;
        }
        let views: Vec<(&str, &FileFacts)> = self
            .files
            .iter()
            .map(|(r, s)| (r.as_str(), &s.facts))
            .collect();
        let (index, _name) = self.backend.build_index(&views);
        self.usage_index = Some(index);
        self.usage_index_dirty = false;
        self.full_usage_rebuilds += 1;
    }

    /// Apply a just-changed (or just-removed) file to the cached usage index.
    /// Falls back to a full rebuild if the index is not initialized or the
    /// active backend does not support incremental updates.
    fn update_usage_index_for_file(&mut self, rel: &str) {
        if self.usage_index.is_none() || !self.backend.supports_incremental() {
            self.usage_index_dirty = true;
            self.refresh_usage_index_if_dirty();
            return;
        }
        let backend = self.backend;
        let updated = {
            let Some(index) = self.usage_index.as_mut() else {
                return;
            };
            let facts = self.files.get(rel).map(|stored| &stored.facts);
            backend.update_file_index(index, rel, facts)
        };
        if updated {
            self.usage_index_dirty = false;
            self.incremental_usage_updates += 1;
        } else {
            self.usage_index_dirty = true;
            self.refresh_usage_index_if_dirty();
        }
    }

    /// Force a full rebuild of the cached usage index. Used as a recovery
    /// mechanism when the index may be out of sync (e.g. after reresolve_all).
    pub fn rebuild_usage_index(&mut self) {
        self.usage_index_dirty = true;
        self.refresh_usage_index_if_dirty();
    }

    /// Counters for the cached usage index: how many full rebuilds and how
    /// many per-file incremental updates have been performed. Used by tests
    /// and the benchmark harness to verify the incremental path stays active.
    pub fn usage_index_diagnostics(&self) -> UsageIndexDiagnostics {
        UsageIndexDiagnostics {
            full_usage_rebuilds: self.full_usage_rebuilds,
            incremental_usage_updates: self.incremental_usage_updates,
        }
    }

    /// Re-resolve every stored file's import specifiers without reparsing.
    /// Needed when the workspace file set changed (adds/removes/renames): a
    /// specifier that was unresolved may now resolve, and one that resolved to
    /// a deleted file is now dangling. `resolve` receives (rel, lang, spec).
    pub fn reresolve_all(&mut self, resolve: &dyn Fn(&str, Language, &str) -> Option<String>) {
        let mut rels: Vec<String> = self.files.keys().cloned().collect();
        rels.sort();
        let mut changed: Vec<String> = Vec::new();
        for rel in rels {
            let Some(stored) = self.files.get_mut(&rel) else { continue };
            let lang = stored.lang;
            let old_targets = stored.resolved_imports.clone();
            let mut any_import_changed = false;
            let mut new_targets: Vec<String> = Vec::new();
            for imp in &mut stored.facts.imports {
                let resolved = {
                    let r1 = |spec: &str| resolve(&rel, lang, spec);
                    resolve_import_spec(imp, lang, &r1)
                };
                if imp.resolved != resolved {
                    imp.resolved = resolved;
                    any_import_changed = true;
                }
                if let Some(target) = &imp.resolved {
                    if target != &rel {
                        new_targets.push(target.clone());
                    }
                }
            }
            new_targets.sort();
            new_targets.dedup();
            if new_targets == old_targets && !any_import_changed {
                continue;
            }
            let targets_changed = new_targets != old_targets;
            stored.resolved_imports = new_targets.clone();
            if targets_changed {
                // Update the file-level dependent edges without reparsing.
                for target in &old_targets {
                    let mut empty = false;
                    if let Some(set) = self.dependents.get_mut(target) {
                        set.remove(&rel);
                        empty = set.is_empty();
                    }
                    if empty {
                        self.dependents.remove(target);
                    }
                }
                for target in &new_targets {
                    self.dependents
                        .entry(target.clone())
                        .or_default()
                        .insert(rel.clone());
                }
            }
            changed.push(rel);
        }
        for rel in changed {
            self.update_usage_index_for_file(&rel);
        }
    }

    /// The (size, mtime) signature facts were last parsed from, if any.
    pub fn signature(&self, rel: &str) -> Option<(u64, u64)> {
        self.files.get(rel).map(|s| s.signature)
    }

    /// Drop all facts and edges for `rel` (file deleted or became unsupported).
    pub fn remove(&mut self, rel: &str) {
        let targets = self
            .files
            .get(rel)
            .map(|s| s.resolved_imports.clone())
            .unwrap_or_default();
        if self.files.remove(rel).is_some() {
            self.drop_edges(rel, &targets);
            self.dependents.remove(rel);
        }
        // Update the cached usage index incrementally: dependents' bindings may
        // have referenced this file's exports/re-exports, which are now gone.
        self.update_usage_index_for_file(rel);
    }

    /// Remove `rel` from the dependent set of each target it imported.
    fn drop_edges(&mut self, rel: &str, targets: &[String]) {
        for t in targets {
            if let Some(set) = self.dependents.get_mut(t) {
                set.remove(rel);
                if set.is_empty() {
                    self.dependents.remove(t);
                }
            }
        }
    }

    fn remove_edges_for(&mut self, rel: &str) {
        // Read old targets before the record is replaced by upsert.
        let targets: Vec<String> = self
            .files
            .get(rel)
            .map(|s| s.resolved_imports.clone())
            .unwrap_or_default();
        self.drop_edges(rel, &targets);
    }

    /// Facts for one file plus its dependents, for the `code.info` RPC.
    /// Returns dependents even when the file itself has no stored facts
    /// (e.g. unsupported language that others still import).
    pub fn info(&self, rel: &str) -> CodeInfo {
        let stored = self.files.get(rel);
        let dependents: Vec<String> = self
            .dependents
            .get(rel)
            .map(|s| {
                let mut v: Vec<String> = s.iter().cloned().collect();
                v.sort();
                v
            })
            .unwrap_or_default();
        CodeInfo {
            imports: stored.map(|s| s.facts.imports.clone()).unwrap_or_default(),
            exports: stored.map(|s| s.facts.exports.clone()).unwrap_or_default(),
            symbols: stored.map(|s| s.facts.symbols.clone()).unwrap_or_default(),
            dependents,
        }
    }

    /// Find usages of symbol `name` defined in `rel`. Builds a UsageIndex over
    /// the current facts on each call — cheap enough for interactive queries on
    /// typical projects; callers should debounce.
    pub fn find_usages(&self, rel: &str, name: &str) -> Option<(Vec<SymbolUsage>, usize)> {
        let ui = self.usage_index.as_ref().expect("usage index refreshed by engine");
        ui.find_usages(rel, name)
    }

    /// Iterate stored files as (rel, facts, resolved_import_targets, lang).
    /// Used by the SIG layer to refresh per-file dependency edges without
    /// reparsing; `lang` lets consumers apply language-aware diagnostics.
    pub fn iter_files(&self) -> impl Iterator<Item = (&str, &FileFacts, &[String], Language)> {
        self.files
            .iter()
            .map(|(rel, s)| (rel.as_str(), &s.facts, s.resolved_imports.as_slice(), s.lang))
    }

    /// Materialise all resolved symbol usages as graph edges. Refreshes the
    /// usage index first when dirty. Runs on the engine worker — O(refs).
    pub fn resolved_usage_edges(&mut self) -> Vec<ResolvedUsageEdge> {
        self.refresh_usage_index_if_dirty();
        let Some(ui) = self.usage_index.as_ref() else {
            return Vec::new();
        };
        let files: HashMap<String, FileFacts> = self
            .files
            .iter()
            .map(|(r, s)| (r.clone(), s.facts.clone()))
            .collect();
        ui.resolved_edges(&files)
    }

    /// All resolved file→file edges, for the graph overlay. Capped at MAX_EDGES.
    pub fn edges(&self) -> Vec<(String, String)> {
        let mut out = Vec::new();
        for (from, stored) in &self.files {
            for to in &stored.resolved_imports {
                out.push((from.clone(), to.clone()));
                if out.len() >= MAX_EDGES {
                    return out;
                }
            }
        }
        out.sort();
        out
    }

    pub fn stats(&self) -> CodeStats {
        let unresolved: usize = self
            .files
            .values()
            .flat_map(|s| s.facts.imports.iter())
            .filter(|i| i.resolved.is_none() && is_local_spec(&i.spec, &i.kind))
            .count();
        CodeStats {
            analysed_files: self.files.len(),
            unresolved_local_imports: unresolved,
            total_edges: self.files.values().map(|s| s.resolved_imports.len()).sum(),
        }
    }

    /// Forget files that no longer exist in the scan (deleted/renamed/unsupported).
    pub fn retain_files(&mut self, keep: &HashSet<String>) {
        let stale: Vec<String> = self
            .files
            .keys()
            .filter(|k| !keep.contains(*k))
            .cloned()
            .collect();
        for rel in stale {
            self.remove(&rel);
        }
    }
}

fn is_local_spec(spec: &str, kind: &str) -> bool {
    // Bare package specifiers and extern-crate uses are expected to be unresolved;
    // count only specs that look like they should resolve inside the project.
    match kind {
        "use" | "mod" => {
            spec.starts_with("crate::") || spec.starts_with("self::") || spec.starts_with("super::")
        }
        _ => spec.starts_with('.'),
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeInfo {
    pub imports: Vec<ImportSpec>,
    pub exports: Vec<ExportItem>,
    pub symbols: Vec<SymbolItem>,
    pub dependents: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeStats {
    pub analysed_files: usize,
    pub unresolved_local_imports: usize,
    pub total_edges: usize,
}

// ---------------------------------------------------------------------------
// Symbol references & usage resolution
// ---------------------------------------------------------------------------

/// Separate, larger cap for reference lists — files legitimately contain more
/// identifier occurrences than declarations.
const MAX_REFS_PER_FILE: usize = 2048;
/// Cap on usages returned by a single query.
pub const MAX_USAGES: usize = 2000;

fn push_ref(facts: &mut FileFacts, r: RefItem) {
    if facts.references.len() < MAX_REFS_PER_FILE {
        facts.references.push(r);
    }
}

/// Parent kinds whose `name`/`key`/`property` field child is a declaration or
/// literal key, never a usage. Checked via field comparison, not kind alone.
fn is_decl_name_child(node: tree_sitter::Node) -> bool {
    let Some(p) = node.parent() else { return false };
    // NB: "property" is deliberately absent — member_expression.property is a
    // usage (`u.api`), not a binding.
    for field in ["name", "key", "alias"] {
        if p.child_by_field_name(field).map_or(false, |n| n == node) {
            return true;
        }
    }
    false
}

/// JS/TS identifier positions that bind rather than reference.
fn is_js_binding_position(node: tree_sitter::Node) -> bool {
    let Some(p) = node.parent() else { return true };
    if is_decl_name_child(node) {
        return true;
    }
    match p.kind() {
        // import/export specifier names are bindings, not usages
        "export_specifier" | "import_specifier" | "namespace_import" | "import_clause" => true,
        // function parameters and destructuring patterns bind names
        "required_parameter" | "optional_parameter" => true,
        k if k.contains("pattern") => true,
        // JSX attribute names (`className`, `onClick`) are not value references
        "jsx_attribute" => true,
        // labels
        "labeled_statement" | "break_statement" | "continue_statement" => true,
        _ => false,
    }
}

fn member_object_text<'a>(member: tree_sitter::Node, src: &'a [u8]) -> Option<String> {
    let obj = member.child_by_field_name("object")?;
    if obj.kind() == "identifier" {
        Some(text(obj, src).to_string())
    } else {
        None
    }
}

/// Record identifier usages for JS/TS-family trees.
fn collect_js_references(root: tree_sitter::Node, src: &[u8], facts: &mut FileFacts) {
    let mut stack = vec![root];
    while let Some(node) = stack.pop() {
        // Import statements only introduce bindings; their identifiers are
        // already captured as ImportBindings.
        if node.kind() == "import_statement" {
            continue;
        }
        match node.kind() {
            "identifier" | "type_identifier" | "shorthand_property_identifier" | "property_identifier" => {
                if !is_js_binding_position(node) {
                    let name = text(node, src);
                    if !name.is_empty() && name.len() <= 128 {
                        let p = node.parent();
                        let mut kind: &'static str = "plain";
                        let mut via: Option<String> = None;
                        // call_expression `f(...)` / member `o.f(...)`
                        if let Some(par) = p {
                            if par.kind() == "call_expression"
                                && par.child_by_field_name("function").map_or(false, |f| f == node)
                            {
                                kind = "call";
                            } else if par.kind() == "member_expression"
                                && par.child_by_field_name("property").map_or(false, |pr| pr == node)
                            {
                                via = member_object_text(par, src);
                                // member call when the member expr is the callee
                                let is_call = par
                                    .parent()
                                    .map_or(false, |gp| {
                                        gp.kind() == "call_expression"
                                            && gp.child_by_field_name("function").map_or(false, |f| f == par)
                                    });
                                kind = if is_call { "member-call" } else { "member" };
                            } else if node.kind() == "type_identifier" {
                                kind = "type";
                            }
                        }
                        push_ref(facts, RefItem {
                            name: name.to_string(),
                            line: line_of(node),
                            kind,
                            via,
                            scope_depth: 0,
                        });
                    }
                }
            }
            _ => {}
        }
        let mut cursor = node.walk();
        for child in node.named_children(&mut cursor) {
            stack.push(child);
        }
    }
}

/// Rust identifier positions that bind rather than reference.
fn is_rust_binding_position(node: tree_sitter::Node) -> bool {
    let Some(p) = node.parent() else { return true };
    // Path segments (`util::Thing`) are usages, not bindings — scoped_identifier
    // uses "name"/"scope" fields for its parts.
    if p.kind() == "scoped_identifier" || p.kind() == "scoped_type_identifier" {
        return false;
    }
    if is_decl_name_child(node) {
        return true;
    }
    match p.kind() {
        "use_declaration" | "parameter" | "self_parameter" | "let_declaration" => {
            // let_declaration: only the pattern (before `=`) binds; value
            // identifiers are usages. Distinguish by position relative to `=`.
            if p.kind() == "let_declaration" {
                let eq = p
                    .children(&mut p.walk())
                    .find(|c| c.kind() == "=")
                    .map(|c| c.start_byte());
                match eq {
                    Some(eq_byte) => node.start_byte() < eq_byte,
                    None => true,
                }
            } else {
                true
            }
        }
        k if k.contains("pattern") => true,
        _ => false,
    }
}

fn collect_rust_references(root: tree_sitter::Node, src: &[u8], facts: &mut FileFacts) {
    let mut stack = vec![root];
    while let Some(node) = stack.pop() {
        if node.kind() == "use_declaration" {
            continue;
        }
        match node.kind() {
            "identifier" | "type_identifier" => {
                if !is_rust_binding_position(node) {
                    let name = text(node, src);
                    if !name.is_empty() && name.len() <= 128 {
                        let p = node.parent();
                        let mut kind: &'static str = "plain";
                        let mut via: Option<String> = None;
                        if let Some(par) = p {
                            if par.kind() == "call_expression"
                                && par.child_by_field_name("function").map_or(false, |f| f == node)
                            {
                                kind = "call";
                            } else if par.kind() == "scoped_identifier" {
                                // Path segment — only the leaf is the referenced name;
                                // record it as a path ref with the full path context.
                                if par.child_by_field_name("name").map_or(false, |n| n == node)
                                    || par.named_children(&mut par.walk()).last().map_or(false, |n| n == node)
                                {
                                    kind = "path";
                                    via = Some(text(par, src).to_string());
                                }
                            } else if par.kind() == "field_expression"
                                && par.child_by_field_name("field").map_or(false, |f| f == node)
                            {
                                let obj = par.child_by_field_name("value");
                                via = obj.and_then(|o| {
                                    if o.kind() == "identifier" {
                                        Some(text(o, src).to_string())
                                    } else {
                                        None
                                    }
                                });
                                let is_call = par.parent().map_or(false, |gp| {
                                    gp.kind() == "call_expression"
                                        && gp.child_by_field_name("function").map_or(false, |f| f == par)
                                });
                                kind = if is_call { "member-call" } else { "member" };
                            } else if node.kind() == "type_identifier" {
                                kind = "type";
                            }
                        }
                        push_ref(facts, RefItem {
                            name: name.to_string(),
                            line: line_of(node),
                            kind,
                            via,
                            scope_depth: 0,
                        });
                    }
                }
            }
            _ => {}
        }
        let mut cursor = node.walk();
        for child in node.named_children(&mut cursor) {
            stack.push(child);
        }
    }
}

// ---------------------------------------------------------------------------
// Usage resolution (symbol-level, syntax-based)
// ---------------------------------------------------------------------------

/// Where a usage was resolved from. `via` describes the syntactic path, not a
/// semantic guarantee — all results are static-analysis candidates.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum UsageVia {
    /// Reference inside the file that defines the symbol.
    SameFile,
    /// File imports the symbol's name directly from the defining file.
    Import,
    /// Reached through one or more `export … from` hops.
    Reexport,
    /// `import * as ns` member access (`ns.symbol`) — name match only.
    Namespace,
    /// `export * from` re-export — the name may come from anywhere; weakest.
    Star,
    /// `use foo::*` glob import — every exported name is a candidate.
    Glob,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolUsage {
    pub file: String,
    pub line: u32,
    pub name: String,
    /// `call` | `member` | `member-call` | `plain` | `type` | `path`
    pub kind: &'static str,
    pub via: UsageVia,
    /// True when the match is a name-level guess (namespace/star re-export)
    /// rather than a binding-resolved reference.
    pub estimated: bool,
}

/// A symbol-level usage edge resolved through the `UsageIndex`: "the symbol
/// (or file) at `from` references `to_name` defined in `to_file` at `to_line`."
/// This is the structural input the Software Intelligence Graph consumes.
#[derive(Debug, Clone, PartialEq)]
pub struct ResolvedUsageEdge {
    /// File containing the reference.
    pub from_file: String,
    /// Top-level symbol enclosing the reference site (name, decl line), or
    /// `None` when the reference sits at module top level.
    pub from_symbol: Option<(String, u32)>,
    /// Reference line (1-based).
    pub line: u32,
    /// Reference kind: `call` | `member` | `member-call` | `plain` | `type` | `path`.
    pub ref_kind: &'static str,
    /// Target file and symbol name.
    pub to_file: String,
    pub to_name: String,
    /// Target definition line (0 when only an export alias is known).
    pub to_line: u32,
    /// `import` | `reexport` | `namespace` | `star` | `glob` | `sameFile`.
    pub via: UsageVia,
    /// Name-level guess rather than a binding-resolved match.
    pub estimated: bool,
}

/// Cap on materialised usage edges per refresh.
pub const MAX_USAGE_EDGES: usize = 100_000;

#[derive(Debug, Clone)]
struct BindingTarget {
    /// Canonical (file, exported name) this local name resolves to.
    file: String,
    name: String,
    via: UsageVia,
    estimated: bool,
    /// For namespace bindings: member refs `local.X` match exported name X.
    namespace: bool,
}

/// Local definition info for a (file, name) pair — the name references use
/// inside the file, and whether the name is exported.
#[derive(Debug, Clone)]
pub struct DefInfo {
    pub local: String,
    pub exported: bool,
    /// Approximate lexical nesting depth of this definition (0 = module top
    /// level). Used to disambiguate shadowed same-name symbols.
    pub scope_depth: u32,
}

/// Precomputed per-file symbol-usage index. Built once and then updated per
/// changed file; `find_usages` calls are cheap lookups. Per-file tables are
/// kept separately so a single file change only touches that file's entries
/// (plus reverse-reachable importers when a re-export map changes).
#[derive(Debug, Default)]
pub struct UsageIndex {
    /// file -> name -> all definitions with that name in that file, including
    /// shadowed ones at different scopes. Kept as a Vec so same-name symbols
    /// in different scopes are not lost.
    defs: HashMap<String, HashMap<String, Vec<DefInfo>>>,
    /// file -> local name -> resolved targets
    bindings: HashMap<String, Vec<(String, BindingTarget)>>,
    /// file -> refs grouped for scanning
    refs: HashMap<String, Vec<RefItem>>,
    /// file -> (via-object/root-segment, member-or-leaf name) -> ref locations
    member_refs: HashMap<String, HashMap<(String, String), Vec<(u32, &'static str)>>>,
    /// (canonical file, canonical name) -> [(re-exporting file, name there)]
    /// so namespace/module member refs can be matched through re-exports.
    rev_reexports: HashMap<(String, String), Vec<(String, String)>>,
    /// file -> import facts snapshot used to recompute bindings incrementally.
    imports_by_file: HashMap<String, Vec<ImportSpec>>,
    /// (re-exporting file, exported name) -> (source file, source name)
    reexports: HashMap<(String, String), (String, String)>,
    /// file -> re-export entries owned by that file (for incremental removal).
    reexport_entries: HashMap<String, Vec<((String, String), (String, String))>>,
    /// file -> `export * from` source files.
    stars_by_file: HashMap<String, Vec<String>>,
    /// file -> resolved import targets (for reverse-importer maintenance).
    import_targets: HashMap<String, HashSet<String>>,
    /// target file -> files importing it.
    importers: HashMap<String, HashSet<String>>,
}

fn compute_file_defs(facts: &FileFacts) -> HashMap<String, Vec<DefInfo>> {
    let mut defs: HashMap<String, Vec<DefInfo>> = HashMap::new();
    // Definition table: exports first (they carry the local-name alias), then
    // every top-level symbol for same-file/non-exported queries. Same-name
    // symbols at different scopes are all kept (Vec), so shadowed definitions
    // are not lost.
    for e in &facts.exports {
        if e.name == "*" {
            continue;
        }
        defs.entry(e.name.clone()).or_default().push(DefInfo {
            local: e.local.clone().unwrap_or_else(|| e.name.clone()),
            exported: true,
            scope_depth: 0,
        });
    }
    // Add symbols, but skip ones already covered by an export entry with the
    // same local name (avoid duplicate defs for exported items).
    for s in &facts.symbols {
        let already_exported = defs.get(&s.name).map_or(false, |v| {
            v.iter().any(|d| d.local == s.name)
        });
        if !already_exported {
            defs.entry(s.name.clone()).or_default().push(DefInfo {
                local: s.name.clone(),
                exported: s.exported,
                scope_depth: 0,
            });
        }
    }
    defs
}

fn compute_reexport_entries(
    rel: &str,
    facts: &FileFacts,
) -> Vec<((String, String), (String, String))> {
    let mut map: HashMap<(String, String), (String, String)> = HashMap::new();
    for imp in &facts.imports {
        if imp.kind != "export-from" {
            continue;
        }
        let Some(src) = &imp.resolved else { continue };
        for b in &imp.bindings {
            if b.kind == "named" {
                if let Some(imported) = &b.imported {
                    map.insert((rel.to_string(), b.local.clone()), (src.clone(), imported.clone()));
                }
            }
        }
    }
    let mut entries: Vec<_> = map.into_iter().collect();
    entries.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.cmp(&b.1)));
    entries
}

fn compute_stars(facts: &FileFacts) -> Vec<String> {
    let mut out = Vec::new();
    for imp in &facts.imports {
        if imp.kind == "export-from" && imp.bindings.is_empty() {
            if let Some(src) = &imp.resolved {
                out.push(src.clone());
            }
        }
    }
    out
}

fn compute_member_refs(facts: &FileFacts) -> HashMap<(String, String), Vec<(u32, &'static str)>> {
    let mut map: HashMap<(String, String), Vec<(u32, &'static str)>> = HashMap::new();
    for r in &facts.references {
        if let Some(via) = &r.via {
            // Rust path refs store the full `a::b::C` path; index them under
            // the root segment so `foo::bar` matches a `foo` module/namespace
            // binding the same way `ns.bar` does.
            let key = if r.kind == "path" {
                via.split("::").next().unwrap_or(via).to_string()
            } else {
                via.clone()
            };
            map.entry((key, r.name.clone()))
                .or_default()
                .push((r.line, r.kind));
        }
    }
    map
}

fn compute_import_targets(facts: &FileFacts) -> HashSet<String> {
    facts
        .imports
        .iter()
        .filter_map(|imp| imp.resolved.clone())
        .collect()
}

fn compute_file_bindings(
    imports: &[ImportSpec],
    reexports: &HashMap<(String, String), (String, String)>,
    stars: &HashMap<String, Vec<String>>,
) -> Vec<(String, BindingTarget)> {
    let mut file_bindings: Vec<(String, BindingTarget)> = Vec::new();
    for imp in imports {
        let Some(target_file) = &imp.resolved else { continue };
        for b in &imp.bindings {
            match b.kind {
                "named" | "default" => {
                    let src_name = if b.kind == "default" {
                        "default".to_string()
                    } else {
                        b.imported.clone().unwrap_or_else(|| b.local.clone())
                    };
                    let (cf, cn, hopped) = resolve_alias(target_file, &src_name, reexports);
                    file_bindings.push((
                        b.local.clone(),
                        BindingTarget {
                            file: cf,
                            name: cn,
                            via: if hopped { UsageVia::Reexport } else { UsageVia::Import },
                            estimated: false,
                            namespace: false,
                        },
                    ));
                    // If the resolved file star-re-exports other files, the
                    // same name may originate there — record an explicitly
                    // estimated alias.
                    for s in stars.get(target_file).map(|v| v.as_slice()).unwrap_or(&[]) {
                        let (sf, sn, shops) = resolve_alias(s, &src_name, reexports);
                        file_bindings.push((
                            b.local.clone(),
                            BindingTarget {
                                file: sf,
                                name: sn,
                                via: if shops { UsageVia::Reexport } else { UsageVia::Star },
                                estimated: true,
                                namespace: false,
                            },
                        ));
                    }
                }
                "namespace" => {
                    file_bindings.push((
                        b.local.clone(),
                        BindingTarget {
                            file: target_file.clone(),
                            name: String::new(),
                            via: UsageVia::Namespace,
                            estimated: true,
                            namespace: true,
                        },
                    ));
                }
                "glob" => {
                    // `use foo::*`: every name of the target is a candidate —
                    // wildcard local, estimated matches.
                    let (cf, _, _) = resolve_alias(target_file, "*", reexports);
                    file_bindings.push((
                        "*".to_string(),
                        BindingTarget {
                            file: cf,
                            name: "*".to_string(),
                            via: UsageVia::Glob,
                            estimated: true,
                            namespace: false,
                        },
                    ));
                }
                _ => {}
            }
        }
    }
    file_bindings
}

fn resolve_alias(
    file: &str,
    name: &str,
    reexports: &HashMap<(String, String), (String, String)>,
) -> (String, String, bool) {
    let mut cur = (file.to_string(), name.to_string());
    let mut hops = 0;
    while hops < 8 {
        match reexports.get(&(cur.0.clone(), cur.1.clone())) {
            Some(next) => {
                cur = next.clone();
                hops += 1;
            }
            None => break,
        }
    }
    (cur.0, cur.1, hops > 0)
}

impl UsageIndex {
    /// Build the index from `(rel_path, facts)` pairs. `facts.imports[].resolved`
    /// must already be populated (the engine does this during `upsert`).
    pub fn build(files: &[(&str, &FileFacts)]) -> Self {
        let mut idx = UsageIndex::default();
        // First pass: install every file's local entries and global
        // re-export/star/importer metadata. Bindings are computed afterwards
        // so alias resolution sees the final re-export graph regardless of
        // iteration order.
        for (rel, facts) in files {
            let entries = compute_reexport_entries(rel, facts);
            let stars = compute_stars(facts);
            idx.install_file_state(rel, facts, entries, stars);
        }
        for rev in idx.rev_reexports.values_mut() {
            rev.sort();
            rev.dedup();
        }
        let rels: Vec<String> = files.iter().map(|(rel, _)| (*rel).to_string()).collect();
        for rel in rels {
            idx.recompute_bindings(&rel);
        }
        idx
    }

    /// Replace one file's contributions in the index. Unaffected files' defs,
    /// refs and bindings are left untouched; only reverse-reachable importers
    /// are refreshed when this file's re-export/star maps changed.
    pub fn upsert_file(&mut self, rel: &str, facts: &FileFacts) {
        let old_entries = self
            .reexport_entries
            .get(rel)
            .cloned()
            .unwrap_or_default();
        let old_stars = self.stars_by_file.get(rel).cloned().unwrap_or_default();
        let new_entries = compute_reexport_entries(rel, facts);
        let new_stars = compute_stars(facts);
        let maps_changed = old_entries != new_entries || old_stars != new_stars;
        self.remove_file_state(rel);
        self.install_file_state(rel, facts, new_entries, new_stars);
        self.recompute_bindings(rel);
        if maps_changed {
            self.propagate_binding_changes(rel);
        }
    }

    /// Drop one file's contributions. Files that imported it keep their
    /// bindings until their own facts are re-resolved (matching a full build
    /// over those same facts); re-export propagation refreshes them when the
    /// removed file owned `export … from` entries.
    pub fn remove_file(&mut self, rel: &str) {
        let maps_changed = self
            .reexport_entries
            .get(rel)
            .map_or(false, |entries| !entries.is_empty())
            || self
                .stars_by_file
                .get(rel)
                .map_or(false, |stars| !stars.is_empty());
        self.remove_file_state(rel);
        if maps_changed {
            self.propagate_binding_changes(rel);
        }
    }

    fn install_file_state(
        &mut self,
        rel: &str,
        facts: &FileFacts,
        entries: Vec<((String, String), (String, String))>,
        stars: Vec<String>,
    ) {
        self.imports_by_file
            .insert(rel.to_string(), facts.imports.clone());
        self.defs
            .insert(rel.to_string(), compute_file_defs(facts));
        self.refs
            .insert(rel.to_string(), facts.references.clone());
        let member_refs = compute_member_refs(facts);
        if member_refs.is_empty() {
            self.member_refs.remove(rel);
        } else {
            self.member_refs.insert(rel.to_string(), member_refs);
        }
        for (key, value) in &entries {
            self.reexports.insert(key.clone(), value.clone());
            let rev = self.rev_reexports.entry(value.clone()).or_default();
            let owner = (key.0.clone(), key.1.clone());
            if !rev.contains(&owner) {
                rev.push(owner);
                rev.sort();
            }
        }
        self.reexport_entries.insert(rel.to_string(), entries);
        if stars.is_empty() {
            self.stars_by_file.remove(rel);
        } else {
            self.stars_by_file.insert(rel.to_string(), stars);
        }
        let targets = compute_import_targets(facts);
        for target in &targets {
            self.importers
                .entry(target.clone())
                .or_default()
                .insert(rel.to_string());
        }
        self.import_targets.insert(rel.to_string(), targets);
    }

    fn remove_file_state(&mut self, rel: &str) {
        self.defs.remove(rel);
        self.refs.remove(rel);
        self.member_refs.remove(rel);
        self.bindings.remove(rel);
        self.imports_by_file.remove(rel);
        if let Some(entries) = self.reexport_entries.remove(rel) {
            for (key, value) in entries {
                if self.reexports.get(&key) == Some(&value) {
                    self.reexports.remove(&key);
                }
                let mut empty = false;
                if let Some(rev) = self.rev_reexports.get_mut(&value) {
                    rev.retain(|(file, name)| !(file == &key.0 && name == &key.1));
                    empty = rev.is_empty();
                }
                if empty {
                    self.rev_reexports.remove(&value);
                }
            }
        }
        self.stars_by_file.remove(rel);
        if let Some(targets) = self.import_targets.remove(rel) {
            for target in targets {
                let mut empty = false;
                if let Some(set) = self.importers.get_mut(&target) {
                    set.remove(rel);
                    empty = set.is_empty();
                }
                if empty {
                    self.importers.remove(&target);
                }
            }
        }
    }

    fn recompute_bindings(&mut self, file: &str) {
        let bindings = match self.imports_by_file.get(file) {
            Some(imports) => compute_file_bindings(imports, &self.reexports, &self.stars_by_file),
            None => Vec::new(),
        };
        if bindings.is_empty() {
            self.bindings.remove(file);
        } else {
            self.bindings.insert(file.to_string(), bindings);
        }
    }

    /// Recompute bindings for every file that (transitively) imports
    /// `origin`, since alias resolution through `origin`'s re-export map may
    /// have changed. Cycle-safe via `visited`.
    fn propagate_binding_changes(&mut self, origin: &str) {
        let mut visited: HashSet<String> = HashSet::new();
        let mut queue: VecDeque<String> = VecDeque::new();
        if let Some(direct) = self.importers.get(origin) {
            for file in direct {
                if visited.insert(file.clone()) {
                    queue.push_back(file.clone());
                }
            }
        }
        let mut affected: Vec<String> = Vec::new();
        while let Some(file) = queue.pop_front() {
            affected.push(file.clone());
            if let Some(next) = self.importers.get(&file) {
                for importer in next {
                    if visited.insert(importer.clone()) {
                        queue.push_back(importer.clone());
                    }
                }
            }
        }
        affected.sort();
        for file in affected {
            if file == origin {
                continue;
            }
            self.recompute_bindings(&file);
        }
    }

    /// Find usages of `name` defined in `target`. `name` may be an exported
    /// name or a local symbol name. Returns `None` when nothing by that name
    /// is defined in the file. The returned tuple is (usages, total) where
    /// usages is capped at MAX_USAGES.
    pub fn find_usages(&self, target: &str, name: &str) -> Option<(Vec<SymbolUsage>, usize)> {
        let defs = self.defs.get(target)?.get(name)?;
        let mut out: Vec<SymbolUsage> = Vec::new();
        // Key includes `kind`: two different reference kinds can share
        // (file, line, name) — e.g. `f()` and `ns.f()` on one line.
        let mut seen: HashSet<(String, u32, String, &'static str)> = HashSet::new();
        // True when more than one same-name definition exists at different
        // scopes in the target file — same-file refs cannot be precisely
        // attributed and are flagged estimated.
        let ambiguous = defs.len() > 1;
        let mut push = |file: &str, line: u32, ref_name: &str, kind: &'static str,
                        via: UsageVia, estimated: bool| {
            if seen.insert((file.to_string(), line, ref_name.to_string(), kind)) {
                out.push(SymbolUsage {
                    file: file.to_string(),
                    line,
                    name: ref_name.to_string(),
                    kind,
                    via,
                    estimated,
                });
            }
        };

        // Same-file references use the local name (`export {a as b}` → `a`).
        // When multiple same-name definitions exist at different scopes, the
        // reference cannot be precisely attributed — flag as estimated.
        if let Some(rs) = self.refs.get(target) {
            for r in rs {
                if defs.iter().any(|d| r.name == d.local) {
                    push(target, r.line, &r.name, r.kind, UsageVia::SameFile, ambiguous);
                }
            }
        }

        // Cross-file: local names bound to (target, exported-name).
        for (g, binds) in &self.bindings {
            for (local, bt) in binds {
                if bt.namespace {
                    // `ns.symbol` / `module::symbol`. The namespace points at
                    // file bt.file; the queried (target,name) is reachable
                    // through it directly or via a named re-export hop.
                    // Candidate member names: through the namespace's own file
                    // the member name is the name *it* exports — `name` when
                    // bt.file == target, otherwise the re-export alias hn.
                    let mut candidates: Vec<String> = Vec::new();
                    if bt.file == target {
                        candidates.push(name.to_string());
                    } else {
                        if let Some(v) = self
                            .rev_reexports
                            .get(&(target.to_string(), name.to_string()))
                        {
                            for (hf, hn) in v {
                                if *hf == bt.file {
                                    candidates.push(hn.clone());
                                }
                            }
                        }
                        if candidates.is_empty() {
                            continue;
                        }
                    }
                    for cand in candidates {
                        if let Some(locs) = self
                            .member_refs
                            .get(g)
                            .and_then(|map| map.get(&(local.clone(), cand.clone())))
                        {
                            for (line, kind) in locs {
                                push(g, *line, &cand, *kind, UsageVia::Namespace, true);
                            }
                        }
                    }
                    continue;
                }
                // `name == "*"` is a glob wildcard (`use foo::*`).
                if bt.file == target && (bt.name == name || bt.name == "*") {
                    if let Some(rs) = self.refs.get(g) {
                        for r in rs {
                            // Glob imports expose the target's own names, so
                            // references match any same-named local definition.
                            let name_matches = if local == "*" {
                                defs.iter().any(|d| r.name == d.local)
                            } else {
                                r.name == *local
                            };
                            if name_matches {
                                push(g, r.line, &r.name, r.kind, bt.via, bt.estimated);
                            }
                        }
                    }
                }
            }
        }

        out.sort_by(|a, b| {
            a.file
                .cmp(&b.file)
                .then(a.line.cmp(&b.line))
                .then(a.name.cmp(&b.name))
                .then(a.kind.cmp(b.kind))
        });
        let total = out.len();
        out.truncate(MAX_USAGES);
        Some((out, total))
    }

    /// All (file, name) definition pairs — used by impact analysis.
    /// Yields one entry per (file, name, def-info) including shadowed ones.
    pub fn defs(&self) -> impl Iterator<Item = (&str, &str, &DefInfo)> {
        self.defs.iter().flat_map(|(file, names)| {
            names.iter().flat_map(move |(name, defs)| {
                defs.iter().map(move |def| (file.as_str(), name.as_str(), def))
            })
        })
    }

    /// Materialise every resolved reference as a `ResolvedUsageEdge`.
    ///
    /// This is the graph-feed direction of `find_usages`: instead of asking
    /// "who uses X", it emits "X's references point at Y" for every file.
    /// Cost is O(total references × bindings per file); callers run it on the
    /// engine worker after batched updates, never per keystroke.
    /// `files` must contain the `FileFacts` (with resolved imports) for every
    /// indexed file so enclosing-symbol attribution works.
    pub fn resolved_edges(&self, files: &HashMap<String, FileFacts>) -> Vec<ResolvedUsageEdge> {
        let mut out: Vec<ResolvedUsageEdge> = Vec::new();
        let mut seen: HashSet<(String, Option<(String, u32)>, String, String, &'static str)> = HashSet::new();
        let files_sorted: Vec<&String> = {
            let mut v: Vec<&String> = self.refs.keys().collect();
            v.sort();
            v
        };
        for file in files_sorted {
            let Some(refs) = self.refs.get(file) else { continue };
            let facts = files.get(file);
            for r in refs {
                if out.len() >= MAX_USAGE_EDGES {
                    return out;
                }
                let via_obj = r.via.as_deref().map(|v| {
                    if r.kind == "path" {
                        v.split("::").next().unwrap_or(v)
                    } else {
                        v
                    }
                });
                for (tf, tn, via, est) in self.resolve_dependency(file, &r.name, via_obj) {
                    // Only emit edges to names that are actually defined —
                    // bindings can point at imports of non-existent symbols.
                    let defined = self
                        .defs
                        .get(&tf)
                        .map(|names| names.contains_key(&tn))
                        .unwrap_or(false);
                    if !defined {
                        continue;
                    }
                    let from_symbol = facts.and_then(|f| symbol_at(f, r.line)).map(|s| (s.name, s.line));
                    let (_, tline) = self
                        .def_site(files, &tf, &tn)
                        .unwrap_or_else(|| (tn.clone(), 0));
                    let key = (
                        file.clone(),
                        from_symbol.clone(),
                        tf.clone(),
                        tn.clone(),
                        r.kind,
                    );
                    if !seen.insert(key) {
                        continue;
                    }
                    out.push(ResolvedUsageEdge {
                        from_file: file.clone(),
                        from_symbol,
                        line: r.line,
                        ref_kind: r.kind,
                        to_file: tf,
                        to_name: tn,
                        to_line: tline,
                        via,
                        estimated: est,
                    });
                }
            }
        }
        out
    }
}

/// The top-level symbol whose declaration range contains `line` (1-based),
/// preferring the smallest enclosing range. Used for "go to definition"
/// style queries from an arbitrary cursor line.
pub fn symbol_at(facts: &FileFacts, line: u32) -> Option<SymbolItem> {
    facts
        .symbols
        .iter()
        .filter(|s| s.line <= line && line <= s.end_line.max(s.line))
        .min_by_key(|s| s.end_line.saturating_sub(s.line))
        .cloned()
}

// ---------------------------------------------------------------------------
// Impact analysis
// ---------------------------------------------------------------------------

/// One file reached by bounded traversal over resolved import edges.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileImpactItem {
    pub file: String,
    /// BFS depth: 1 = directly connected to the root file.
    pub depth: u32,
    /// File containing the import statement that forms this hop's edge.
    pub edge_file: String,
    /// Raw specifier of that import (`./foo`, `crate::bar`).
    pub via_spec: String,
    /// Import kind (`import` | `export-from` | `use` | `mod` | ...).
    pub via_kind: String,
    /// 1-based line of the import statement inside `edge_file`.
    pub via_line: u32,
    /// Human-readable chain from the root to this file, one entry per hop.
    pub path: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileImpact {
    pub root: String,
    /// `dependents` = files that (transitively) import `root`;
    /// `dependencies` = files `root` (transitively) imports.
    pub direction: String,
    pub items: Vec<FileImpactItem>,
    /// Total reachable files before the result cap.
    pub total: usize,
    pub truncated: bool,
    /// Deepest BFS level actually explored.
    pub max_depth_reached: u32,
}

/// One symbol-level hop in an impact traversal.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolImpactItem {
    pub file: String,
    /// Usage-site: the referenced name as written. Dependency hop: the
    /// resolved target symbol name.
    pub name: String,
    /// Usage site line, or the definition line for dependency hops.
    pub line: u32,
    /// Reference kind (`call` | `member` | ...) or `depends-on`.
    pub kind: String,
    pub via: UsageVia,
    /// True for name-level guesses (namespace/star/glob), never for
    /// binding-resolved matches.
    pub estimated: bool,
    /// BFS depth: 1 = directly connected to the queried symbol.
    pub depth: u32,
    /// For usage hops: the top-level symbol enclosing the reference — the
    /// symbol actually affected by a change to the queried symbol.
    /// `None` for dependency hops and usages outside any top-level symbol.
    pub affected_symbol: Option<String>,
    pub affected_kind: Option<String>,
    pub affected_line: u32,
    /// Human-readable chain of `file::symbol` hops from the query root.
    pub path: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolImpact {
    pub root: String,
    pub name: String,
    /// `dependents` = usages of the symbol (what a change affects);
    /// `dependencies` = symbols the definition's body references.
    pub direction: String,
    pub items: Vec<SymbolImpactItem>,
    pub total: usize,
    pub truncated: bool,
    /// Symbols expanded during traversal (bounded by MAX_IMPACT_EXPANSIONS).
    pub expansions: usize,
}

/// The import statement in `importer`'s facts that resolves to `target`.
fn edge_info(facts: &FileFacts, target: &str) -> Option<(String, &'static str, u32)> {
    facts
        .imports
        .iter()
        .find(|i| i.resolved.as_deref() == Some(target))
        .map(|i| (i.spec.clone(), i.kind, i.line))
}

impl UsageIndex {
    /// Resolve a single reference name occurring in `file` to the symbols it
    /// may refer to — the "go to definition" direction used by dependency
    /// impact. `via_obj` is the member-access object (`u` in `u.api()`, the
    /// root segment of a Rust `a::b` path). Returns
    /// (file, name, via, estimated) candidates; may contain several targets
    /// for ambiguous names — callers must not collapse them silently.
    fn resolve_dependency(
        &self,
        file: &str,
        ref_name: &str,
        via_obj: Option<&str>,
    ) -> Vec<(String, String, UsageVia, bool)> {
        let mut out: Vec<(String, String, UsageVia, bool)> = Vec::new();
        let has_def = |file: &str, name: &str| {
            self.defs
                .get(file)
                .map_or(false, |names| names.contains_key(name))
        };
        // Same-file definition.
        if has_def(file, ref_name) {
            out.push((
                file.to_string(),
                ref_name.to_string(),
                UsageVia::SameFile,
                false,
            ));
        }
        let Some(binds) = self.bindings.get(file) else { return out };
        for (local, bt) in binds {
            if bt.namespace {
                // `ns.member` — only resolvable when the reference is a member
                // access on this namespace object.
                if via_obj == Some(local.as_str()) && has_def(&bt.file, ref_name) {
                    out.push((
                        bt.file.clone(),
                        ref_name.to_string(),
                        UsageVia::Namespace,
                        true,
                    ));
                }
                continue;
            }
            if local == "*" {
                // Glob import: the name is a candidate if the target file
                // defines it.
                if has_def(&bt.file, ref_name) {
                    out.push((
                        bt.file.clone(),
                        ref_name.to_string(),
                        bt.via,
                        true,
                    ));
                }
            } else if local == ref_name && bt.name != "*" {
                out.push((bt.file.clone(), bt.name.clone(), bt.via, bt.estimated));
            }
        }
        out
    }

    /// Definition lookup for dependency hops: (file, name) -> (local name,
    /// definition line). Export aliases resolve to the underlying symbol.
    fn def_site(&self, files: &HashMap<String, FileFacts>, file: &str, name: &str) -> Option<(String, u32)> {
        let defs = self.defs.get(file)?.get(name)?;
        let facts = files.get(file)?;
        let local = defs.iter().find(|d| d.local == name)
            .map(|d| d.local.clone())
            .or_else(|| defs.first().map(|d| d.local.clone()))?;
        if let Some(s) = facts
            .symbols
            .iter()
            .find(|s| s.name == local || s.name == name)
        {
            return Some((s.name.clone(), s.line));
        }
        // Exported name without a matching symbol row (e.g. `export {a as b}`
        // where `a` is itself an export alias) — report the export line.
        facts
            .exports
            .iter()
            .find(|e| e.name == name || e.name == local)
            .map(|e| (e.name.clone(), e.line))
    }
}

impl CodeIndex {
    /// Bounded traversal over resolved file-dependency edges.
    /// `direction`: `"dependents"` (default) walks files that import `rel`;
    /// `"dependencies"` walks files `rel` imports. Cycle-safe via a visited
    /// set; results are deduplicated and capped at `limit`.
    pub fn file_impact(
        &self,
        rel: &str,
        direction: &str,
        max_depth: u32,
        limit: usize,
    ) -> Option<FileImpact> {
        if !self.files.contains_key(rel) {
            return None;
        }
        let dependents_dir = direction != "dependencies";
        let max_depth = max_depth.clamp(1, MAX_IMPACT_DEPTH);
        let limit = limit.clamp(1, MAX_IMPACT_ITEMS);

        let mut items: Vec<FileImpactItem> = Vec::new();
        let mut visited: HashSet<String> = HashSet::from([rel.to_string()]);
        let mut queue: VecDeque<(String, u32, Vec<String>)> = VecDeque::new();
        queue.push_back((rel.to_string(), 0, Vec::new()));
        let mut total = 0usize;
        let mut max_depth_reached = 0u32;
        let mut hit_limit = false;

        while let Some((file, depth, path)) = queue.pop_front() {
            if depth >= max_depth {
                continue;
            }
            if items.len() >= limit {
                hit_limit = true;
                continue;
            }
            // Neighbours: for `dependents`, files importing `file`; for
            // `dependencies`, files `file` imports.
            let neighbours: Vec<(String, String, &'static str, u32)> = if dependents_dir {
                self.dependents
                    .get(&file)
                    .map(|set| {
                        set.iter()
                            .filter_map(|imp| {
                                let facts = &self.files.get(imp)?.facts;
                                edge_info(facts, &file).map(|(spec, kind, line)| {
                                    (imp.clone(), spec, kind, line)
                                })
                            })
                            .collect()
                    })
                    .unwrap_or_default()
            } else {
                self.files
                    .get(&file)
                    .map(|s| {
                        s.resolved_imports
                            .iter()
                            .filter_map(|t| {
                                edge_info(&s.facts, t).map(|(spec, kind, line)| {
                                    (t.clone(), spec, kind, line)
                                })
                            })
                            .collect()
                    })
                    .unwrap_or_default()
            };
            for (next, spec, kind, line) in neighbours {
                if !visited.insert(next.clone()) {
                    continue;
                }
                total += 1;
                max_depth_reached = max_depth_reached.max(depth + 1);
                let edge_file = if dependents_dir { next.clone() } else { file.clone() };
                let desc = if dependents_dir {
                    format!("{} --{} '{}'--> {}", next, kind, spec, file)
                } else {
                    format!("{} --{} '{}'--> {}", file, kind, spec, next)
                };
                let mut next_path = path.clone();
                next_path.push(desc);
                items.push(FileImpactItem {
                    file: next.clone(),
                    depth: depth + 1,
                    edge_file,
                    via_spec: spec,
                    via_kind: kind.to_string(),
                    via_line: line,
                    path: next_path.clone(),
                });
                if items.len() >= limit {
                    hit_limit = true;
                    break;
                }
                queue.push_back((next, depth + 1, next_path));
            }
        }
        let truncated = hit_limit || total > items.len();
        Some(FileImpact {
            root: rel.to_string(),
            direction: if dependents_dir { "dependents" } else { "dependencies" }.to_string(),
            items,
            total,
            truncated,
            max_depth_reached,
        })
    }

    /// Bounded symbol-impact traversal built on `UsageIndex`.
    /// `direction`: `"dependents"` (default) walks usages of the symbol and,
    /// transitively, usages of the top-level symbols containing those usages.
    /// `"dependencies"` walks the symbols referenced inside the definition's
    /// body, transitively.
    pub fn symbol_impact(
        &self,
        rel: &str,
        name: &str,
        direction: &str,
        max_depth: u32,
        limit: usize,
    ) -> Option<SymbolImpact> {
        let ui = self.usage_index.as_ref().expect("usage index refreshed by engine");
        // Symbol must be defined (exported name or local symbol name).
        if !ui.defs().any(|(f, n, _)| f == rel && n == name) {
            return None;
        }
        let facts_map: HashMap<String, FileFacts> = self
            .files
            .iter()
            .map(|(r, s)| (r.clone(), s.facts.clone()))
            .collect();
        let deps_dir = direction == "dependencies";
        let max_depth = max_depth.clamp(1, MAX_IMPACT_DEPTH);
        let limit = limit.clamp(1, MAX_IMPACT_ITEMS);

        let mut items: Vec<SymbolImpactItem> = Vec::new();
        let mut seen_items: HashSet<(String, u32, String)> = HashSet::new();
        let mut visited: HashSet<(String, String)> = HashSet::from([(rel.to_string(), name.to_string())]);
        let mut queue: VecDeque<(String, String, u32, Vec<String>)> = VecDeque::new();
        queue.push_back((
            rel.to_string(),
            name.to_string(),
            0,
            vec![format!("{}::{}", rel, name)],
        ));
        let mut expansions = 0usize;
        let mut truncated = false;

        while let Some((file, sym, depth, path)) = queue.pop_front() {
            if expansions >= MAX_IMPACT_EXPANSIONS || items.len() >= limit {
                truncated = true;
                break;
            }
            if depth >= max_depth {
                continue;
            }
            expansions += 1;

            if !deps_dir {
                // ---- dependents direction: usages of (file, sym) ----
                let Some((usages, _)) = ui.find_usages(&file, &sym) else { continue };
                for u in usages {
                    if items.len() >= limit {
                        truncated = true;
                        break;
                    }
                    let aff = facts_map
                        .get(&u.file)
                        .and_then(|f| symbol_at(f, u.line));
                    let key = (u.file.clone(), u.line, format!("{}:{}", u.name, u.kind));
                    if !seen_items.insert(key) {
                        continue;
                    }
                    let hop = format!("{}::{}", u.file, aff.as_ref().map(|s| s.name.as_str()).unwrap_or(&u.name));
                    let mut next_path = path.clone();
                    next_path.push(hop.clone());
                    items.push(SymbolImpactItem {
                        file: u.file.clone(),
                        name: u.name.clone(),
                        line: u.line,
                        kind: u.kind.to_string(),
                        via: u.via,
                        estimated: u.estimated,
                        depth: depth + 1,
                        affected_symbol: aff.as_ref().map(|s| s.name.clone()),
                        affected_kind: aff.as_ref().map(|s| s.kind.clone()),
                        affected_line: aff.as_ref().map(|s| s.line).unwrap_or(0),
                        path: next_path.clone(),
                    });
                    // Transitive: the enclosing symbol now "depends" on our
                    // symbol — its own usages are impacted too.
                    if let Some(a) = aff {
                        if depth + 1 < max_depth
                            && visited.insert((u.file.clone(), a.name.clone()))
                        {
                            queue.push_back((u.file.clone(), a.name.clone(), depth + 1, next_path));
                        }
                    }
                }
            } else {
                // ---- dependencies direction: refs inside the body ----
                let def_local = ui
                    .defs()
                    .find(|(f, n, _)| *f == file && *n == sym)
                    .map(|(_, _, d)| d.local.clone())
                    .unwrap_or_else(|| sym.clone());
                let Some(facts) = facts_map.get(&file) else { continue };
                let Some(s) = facts
                    .symbols
                    .iter()
                    .find(|s| s.name == def_local || s.name == sym)
                else {
                    continue;
                };
                let (lo, hi) = (s.line, s.end_line.max(s.line));
                for r in facts
                    .references
                    .iter()
                    .filter(|r| r.line >= lo && r.line <= hi)
                {
                    if items.len() >= limit {
                        truncated = true;
                        break;
                    }
                    let via_obj = r.via.as_deref().map(|v| {
                        if r.kind == "path" {
                            v.split("::").next().unwrap_or(v)
                        } else {
                            v
                        }
                    });
                    for (tf, tn, via, est) in ui.resolve_dependency(&file, &r.name, via_obj) {
                        if items.len() >= limit {
                            truncated = true;
                            break;
                        }
                        let (_, dline) = ui
                            .def_site(&facts_map, &tf, &tn)
                            .unwrap_or_else(|| (tn.clone(), 0));
                        let key = (tf.clone(), dline, format!("{}:{}", tn, "depends-on"));
                        if !seen_items.insert(key) {
                            continue;
                        }
                        let hop = format!("{}::{}", tf, tn);
                        let mut next_path = path.clone();
                        next_path.push(hop.clone());
                        items.push(SymbolImpactItem {
                            file: tf.clone(),
                            name: tn.clone(),
                            line: dline,
                            kind: "depends-on".to_string(),
                            via,
                            estimated: est,
                            depth: depth + 1,
                            affected_symbol: None,
                            affected_kind: None,
                            affected_line: 0,
                            path: next_path.clone(),
                        });
                        if depth + 1 < max_depth
                            && visited.insert((tf.clone(), tn.clone()))
                        {
                            queue.push_back((tf, tn, depth + 1, next_path));
                        }
                    }
                }
            }
        }
        Some(SymbolImpact {
            root: rel.to_string(),
            name: name.to_string(),
            direction: if deps_dir { "dependencies" } else { "dependents" }.to_string(),
            total: items.len(),
            truncated: truncated || items.len() >= limit,
            expansions,
            items,
        })
    }
}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_languages() {
        assert_eq!(language_for_path("a/b.ts"), Some(Language::TypeScript));
        assert_eq!(language_for_path("a.tsx"), Some(Language::Tsx));
        assert_eq!(language_for_path("a.jsx"), Some(Language::JavaScript));
        assert_eq!(language_for_path("a.rs"), Some(Language::Rust));
        assert_eq!(language_for_path("a.py"), None);
        assert_eq!(language_for_path("Makefile"), None);
    }

    #[test]
    fn parses_ts_imports_exports_symbols() {
        let src = r#"
import React from 'react';
import { helper, type Foo } from './util';
import * as path from 'node:path';
export { helper } from './reexport';
export * from './all';
export const VERSION = '1.0';
export function main() {}
interface Config { x: number }
class Service {}
const local = 1;
export default class App {}
"#;
        let f = analyze(Language::TypeScript, src);
        let specs: Vec<&str> = f.imports.iter().map(|i| i.spec.as_str()).collect();
        assert!(specs.contains(&"react"));
        assert!(specs.contains(&"./util"));
        assert!(specs.contains(&"./reexport")); // export-from recorded as import edge
        assert!(specs.contains(&"./all"));
        // names bound
        let util = f.imports.iter().find(|i| i.spec == "./util").unwrap();
        assert!(util.names.contains(&"helper".to_string()) || util.names.contains(&"Foo".to_string()));
        // symbols
        let names: Vec<&str> = f.symbols.iter().map(|s| s.name.as_str()).collect();
        assert!(names.contains(&"main"));
        assert!(names.contains(&"VERSION"));
        assert!(names.contains(&"Config"));
        assert!(names.contains(&"Service"));
        assert!(names.contains(&"App"));
        // Non-exported lexical declarations are symbols too (kind=variable,
        // exported=false) — nested/variable coverage was extended in the
        // SIG remediation; the old top-level-only extraction skipped them.
        let local = f.symbols.iter().find(|s| s.name == "local").expect("const local should be a symbol");
        assert_eq!(local.kind, "variable");
        assert!(!local.exported);
        // exports
        let enames: Vec<&str> = f.exports.iter().map(|e| e.name.as_str()).collect();
        assert!(enames.contains(&"VERSION"));
        assert!(enames.contains(&"main"));
        assert!(enames.contains(&"helper"));
        assert!(enames.contains(&"*"));
        assert!(enames.contains(&"default"));
    }

    #[test]
    fn parses_require_and_dynamic_import() {
        let src = r#"
const a = require('./a');
async function f() { const b = await import('./b.js'); }
"#;
        let f = analyze(Language::JavaScript, src);
        let specs: Vec<(&str, &str)> = f.imports.iter().map(|i| (i.spec.as_str(), i.kind)).collect();
        assert!(specs.contains(&("./a", "require")));
        assert!(specs.contains(&("./b.js", "dynamic-import")));
    }

    #[test]
    fn parses_rust_use_and_items() {
        let src = r#"
use crate::foo::bar::{self, Baz};
use std::collections::HashMap;
use super::sibling::Thing;
pub struct Config { x: u32 }
fn helper() {}
impl Config { pub fn new() -> Self { Self { x: 0 } } }
mod inner;
"#;
        let f = analyze(Language::Rust, src);
        let specs: Vec<&str> = f.imports.iter().map(|i| i.spec.as_str()).collect();
        assert!(specs.contains(&"crate::foo::bar"));
        assert!(specs.contains(&"std::collections::HashMap"));
        assert!(specs.contains(&"super::sibling::Thing"));
        let names: Vec<&str> = f.symbols.iter().map(|s| s.name.as_str()).collect();
        assert!(names.contains(&"Config"));
        assert!(names.contains(&"helper"));
        assert!(names.contains(&"impl Config"));
        assert!(names.contains(&"inner"));
    }

    #[test]
    fn resolves_js_relative_paths() {
        let files = [
            "src/app.ts",
            "src/util.ts",
            "src/reexport.ts",
            "src/all.ts",
            "src/dir/index.ts",
            "src/foo.tsx",
        ];
        let exists = |r: &str| files.contains(&r);
        assert_eq!(
            resolve_js_module("./util", "src/app.ts", &exists),
            Some("src/util.ts".into())
        );
        assert_eq!(
            resolve_js_module("./dir", "src/app.ts", &exists),
            Some("src/dir/index.ts".into())
        );
        // .js specifier maps to .ts
        assert_eq!(
            resolve_js_module("./foo.js", "src/app.ts", &exists),
            Some("src/foo.tsx".into())
        );
        // bare specifier → external
        assert_eq!(resolve_js_module("react", "src/app.ts", &exists), None);
        // missing file → unresolved
        assert_eq!(resolve_js_module("./nope", "src/app.ts", &exists), None);
        // escape attempt → None
        assert_eq!(resolve_js_module("../../etc", "src/app.ts", &exists), None);
    }

    #[test]
    fn resolves_rust_crate_paths() {
        let files = [
            "src/lib.rs",
            "src/foo.rs",
            "src/foo/bar.rs",
            "src/foo/bar/mod.rs",
            "src/sibling.rs",
            "src/a/b/c.rs",
        ];
        let exists = |r: &str| files.contains(&r);
        assert_eq!(
            resolve_rust_use("crate::foo::bar", "src/lib.rs", &exists),
            Some("src/foo/bar.rs".into())
        );
        assert_eq!(
            resolve_rust_use("crate::a::b::c", "src/lib.rs", &exists),
            Some("src/a/b/c.rs".into())
        );
        // self:: inside src/foo.rs → src/foo/<rest>
        assert_eq!(
            resolve_rust_use("self::bar", "src/foo.rs", &exists),
            Some("src/foo/bar.rs".into())
        );
        // super:: inside src/foo/bar.rs → parent module src/foo
        let files2 = ["src/lib.rs", "src/foo.rs", "src/foo/sibling.rs"];
        let exists2 = |r: &str| files2.contains(&r);
        assert_eq!(
            resolve_rust_use("super::sibling", "src/foo/bar.rs", &exists2),
            Some("src/foo/sibling.rs".into())
        );
        // extern crate → None
        assert_eq!(resolve_rust_use("std::vec::Vec", "src/lib.rs", &exists), None);
        // item inside a file module: util::rust_helper → src/util.rs
        let files3 = ["src/lib.rs", "src/util.rs"];
        let exists3 = |r: &str| files3.contains(&r);
        assert_eq!(
            resolve_rust_use("crate::util::rust_helper", "src/main.rs", &exists3),
            Some("src/util.rs".into())
        );
    }

    #[test]
    fn resolves_rust_local_item_fallback() {
        // `use super::name` / `use super::*` where `name` is an item (not a
        // submodule) of the parent module resolves to the parent module file.
        let files = ["src/lib.rs", "src/foo.rs", "src/foo/bar.rs"];
        let exists = |r: &str| files.contains(&r);
        assert_eq!(
            resolve_rust_use("super::helper_fn", "src/foo/bar.rs", &exists),
            Some("src/foo.rs".into())
        );
        assert_eq!(
            resolve_rust_use("super::*", "src/foo/bar.rs", &exists),
            Some("src/foo.rs".into())
        );
        // `use crate::name` for a crate-root item → src/lib.rs.
        assert_eq!(
            resolve_rust_use("crate::free_fn", "src/foo/bar.rs", &exists),
            Some("src/lib.rs".into())
        );
        // mod.rs parent module file is preferred second.
        let files2 = ["src/lib.rs", "src/foo/mod.rs", "src/foo/bar.rs"];
        let exists2 = |r: &str| files2.contains(&r);
        assert_eq!(
            resolve_rust_use("super::thing", "src/foo/bar.rs", &exists2),
            Some("src/foo/mod.rs".into())
        );
        // Nested qualifiers are unsupported → None (no wrong fallback edge).
        assert_eq!(
            resolve_rust_use("super::super::x", "src/foo/bar.rs", &exists),
            None
        );
        assert_eq!(
            resolve_rust_use("self::crate::x", "src/foo.rs", &exists),
            None
        );
        // Submodule resolution still wins over the item fallback.
        let files3 = ["src/lib.rs", "src/foo.rs", "src/foo/baz.rs", "src/foo/bar.rs"];
        let exists3 = |r: &str| files3.contains(&r);
        assert_eq!(
            resolve_rust_use("super::baz", "src/foo/bar.rs", &exists3),
            Some("src/foo/baz.rs".into())
        );
        // `crate::` inside a `crates/<name>/src/…` layout resolves against that
        // crate's own src dir, not a top-level `src`.
        let files4 = [
            "crates/w/sig/src/lib.rs",
            "crates/w/sig/src/foo.rs",
            "crates/other/src/lib.rs",
        ];
        let exists4 = |r: &str| files4.contains(&r);
        assert_eq!(
            resolve_rust_use("crate::foo", "crates/w/sig/src/lib.rs", &exists4),
            Some("crates/w/sig/src/foo.rs".into())
        );
        // `self::*` in a crate root resolves to the crate root file itself.
        assert_eq!(
            resolve_rust_use("self::*", "crates/w/sig/src/lib.rs", &exists4),
            Some("crates/w/sig/src/lib.rs".into())
        );
    }

    #[test]
    fn test_scope_super_use_prefers_own_module() {
        // `use super::*` inside `#[cfg(test)] mod tests` imports the file's own
        // items — own-module (`self::`) resolution must win over parent-module.
        let exists = |r: &str| ["src/lib.rs", "src/foo.rs", "src/foo/bar.rs"].contains(&r);
        let resolve = |spec: &str| resolve_rust_use(spec, "src/foo/bar.rs", &exists);
        let mut imp = ImportSpec {
            spec: "super::*".into(),
            kind: "use",
            names: vec![],
            bindings: vec![],
            line: 1,
            resolved: None,
            test_scope: true,
        };
        assert_eq!(
            resolve_import_spec(&imp, Language::Rust, &resolve),
            Some("src/foo/bar.rs".into())
        );
        // Non-test `super::` keeps parent-module semantics.
        imp.test_scope = false;
        assert_eq!(
            resolve_import_spec(&imp, Language::Rust, &resolve),
            Some("src/foo.rs".into())
        );
    }

    #[test]
    fn resolves_rust_path_attribute() {
        // `#[path = "..."]` overrides the default module file location.
        let src = r#"#[path = "custom.rs"] mod foo;
#[path = "./dir/mod2.rs"] mod bar;
"#;
        let f = analyze(Language::Rust, src);
        let specs: Vec<&str> = f.imports.iter().filter(|i| i.kind == "mod").map(|i| i.spec.as_str()).collect();
        assert!(specs.contains(&"custom.rs"));
        assert!(specs.contains(&"./dir/mod2.rs"));
        // names are still bound
        let names: Vec<&str> = f.imports.iter().filter(|i| i.kind == "mod").flat_map(|i| i.names.iter()).map(|s| s.as_str()).collect();
        assert!(names.contains(&"foo"));
        assert!(names.contains(&"bar"));
    }

    #[test]
    fn resolves_rust_path_style_spec() {
        // Path-style specs (from #[path]) resolve relative to from_rel's directory.
        let files = ["src/lib.rs", "src/custom.rs", "src/dir/mod2.rs"];
        let exists = |r: &str| files.contains(&r);
        assert_eq!(
            resolve_rust_use("custom.rs", "src/lib.rs", &exists),
            Some("src/custom.rs".into())
        );
        assert_eq!(
            resolve_rust_use("./dir/mod2.rs", "src/lib.rs", &exists),
            Some("src/dir/mod2.rs".into())
        );
        // path escape → None
        assert_eq!(resolve_rust_use("../other.rs", "src/lib.rs", &exists), None);
        // missing → None
        assert_eq!(resolve_rust_use("nope.rs", "src/lib.rs", &exists), None);
    }

    #[test]
    fn rust_mod_decl_is_a_dependency() {
        let src = "mod util;\npub mod inline { pub fn f() {} }\n";
        let f = analyze(Language::Rust, src);
        let imp = f.imports.iter().find(|i| i.kind == "mod").expect("mod import");
        assert_eq!(imp.spec, "self::util");
        // inline module produces a symbol but no file edge
        assert!(f.imports.iter().all(|i| i.spec != "self::inline"));
        assert!(f.symbols.iter().any(|s| s.name == "inline" && s.kind == "module"));
        // and it resolves like self::
        let files = ["src/main.rs", "src/util.rs", "src/util/mod.rs"];
        let exists = |r: &str| files.contains(&r);
        assert_eq!(
            resolve_rust_use(&imp.spec, "src/main.rs", &exists),
            Some("src/util.rs".into())
        );
    }

    #[test]
    fn index_tracks_dependents() {
        let mut idx = CodeIndex::default();
        let exists = |r: &str| ["src/a.ts", "src/b.ts", "src/c.ts"].contains(&r);
        let resolve = |spec: &str| resolve_js_module(spec, "src/a.ts", &exists);
        let mut fa = FileFacts::default();
        fa.imports.push(ImportSpec {
            spec: "./b".into(), kind: "import", names: vec![], bindings: vec![], line: 1, resolved: None, test_scope: false,
        });
        idx.upsert("src/a.ts", Language::TypeScript, fa, (1, 1), &resolve);
        let mut fb = FileFacts::default();
        fb.imports.push(ImportSpec {
            spec: "./c".into(), kind: "import", names: vec![], bindings: vec![], line: 1, resolved: None, test_scope: false,
        });
        idx.upsert("src/b.ts", Language::TypeScript, fb, (1, 1), &|spec| resolve_js_module(spec, "src/b.ts", &exists));
        let info = idx.info("src/c.ts");
        assert_eq!(info.dependents, vec!["src/b.ts".to_string()]);
        let edges = idx.edges();
        assert!(edges.contains(&("src/a.ts".into(), "src/b.ts".into())));
        assert!(edges.contains(&("src/b.ts".into(), "src/c.ts".into())));
        // remove a → its edge to b disappears
        idx.remove("src/a.ts");
        assert!(!idx.edges().contains(&("src/a.ts".into(), "src/b.ts".into())));
    }

    // ---- symbol usage resolution ----

    /// Helper: analyse src, then mark every import resolved via a fixed map.
    fn facts_with_resolved(lang: Language, src: &str, resolved: &[(&str, &str)]) -> FileFacts {
        let mut f = analyze(lang, src);
        for imp in &mut f.imports {
            for (spec, target) in resolved {
                if imp.spec == *spec {
                    imp.resolved = Some(target.to_string());
                }
            }
        }
        f
    }

    fn usage_index(files: &[(&str, FileFacts)]) -> UsageIndex {
        let views: Vec<(&str, &FileFacts)> = files.iter().map(|(r, f)| (*r, f)).collect();
        UsageIndex::build(&views)
    }

    #[test]
    fn usages_named_import_alias_and_calls() {
        let def = facts_with_resolved(
            Language::TypeScript,
            "export function greet(name: string) { return 'hi ' + name; }\nexport const VERSION = 1;\n",
            &[],
        );
        let user = facts_with_resolved(
            Language::TypeScript,
            "import { greet as g, VERSION } from './util';\nexport function main() { g('x'); console.log(VERSION); }\n",
            &[("./util", "src/util.ts")],
        );
        let idx = usage_index(&[("src/util.ts", def), ("src/app.ts", user)]);
        let (usages, total) = idx.find_usages("src/util.ts", "greet").unwrap();
        assert_eq!(total, 1);
        assert_eq!(usages[0].file, "src/app.ts");
        assert_eq!(usages[0].kind, "call");
        assert_eq!(usages[0].via, UsageVia::Import);
        assert!(!usages[0].estimated);
        // VERSION usage is a plain ref
        let (v, _) = idx.find_usages("src/util.ts", "VERSION").unwrap();
        assert_eq!(v.len(), 1);
        assert_eq!(v[0].kind, "plain");
        // same-file: greet's own body has no self-call; check def exists
        assert!(idx.find_usages("src/util.ts", "missing").is_none());
    }

    #[test]
    fn usages_same_file_and_namespace() {
        let def = facts_with_resolved(
            Language::TypeScript,
            "function helper() { return 1; }\nexport function api() { return helper() + helper(); }\nexport { helper as h };\n",
            &[],
        );
        let ns_user = facts_with_resolved(
            Language::TypeScript,
            "import * as u from './util';\nexport const x = u.api() + u.h();\n",
            &[("./util", "src/util.ts")],
        );
        let idx = usage_index(&[("src/util.ts", def), ("src/other.ts", ns_user)]);
        // same-file: api body calls helper twice → 2 usages via export alias h? helper exported as h
        let (h, _) = idx.find_usages("src/util.ts", "h").unwrap();
        // ns_user calls u.h() → namespace estimated; same-file refs to local 'helper' also count under name 'helper'
        assert!(h.iter().any(|u| u.file == "src/other.ts" && u.via == UsageVia::Namespace && u.estimated));
        let (api, _) = idx.find_usages("src/util.ts", "api").unwrap();
        assert!(api.iter().any(|u| u.file == "src/other.ts" && u.kind == "member-call"));
        // local (non-exported-name) query still works for same-file
        let (hl, _) = idx.find_usages("src/util.ts", "helper").unwrap();
        assert!(hl.iter().any(|u| u.file == "src/util.ts" && u.via == UsageVia::SameFile));
    }

    #[test]
    fn usages_reexport_and_default() {
        let def = facts_with_resolved(
            Language::TypeScript,
            "export default function main() { return 42; }\n",
            &[],
        );
        let reexp = facts_with_resolved(
            Language::TypeScript,
            "export { default as boot } from './core';\n",
            &[("./core", "src/core.ts")],
        );
        let user = facts_with_resolved(
            Language::TypeScript,
            "import { boot } from './reexp';\nboot();\n",
            &[("./reexp", "src/reexp.ts")],
        );
        let idx = usage_index(&[
            ("src/core.ts", def),
            ("src/reexp.ts", reexp),
            ("src/app.ts", user),
        ]);
        let (usages, _) = idx.find_usages("src/core.ts", "default").unwrap();
        assert_eq!(usages.len(), 1);
        assert_eq!(usages[0].file, "src/app.ts");
        assert_eq!(usages[0].via, UsageVia::Reexport);
        assert_eq!(usages[0].kind, "call");
    }

    #[test]
    fn usages_rust_use_and_mod() {
        let util = facts_with_resolved(
            Language::Rust,
            "pub fn rust_helper() -> i32 { 7 }\npub struct Thing;\n",
            &[],
        );
        let main = facts_with_resolved(
            Language::Rust,
            "mod util;\nuse crate::util::rust_helper;\nfn main() { let _ = rust_helper(); let _ = util::Thing; }\n",
            &[("self::util", "src/util.rs"), ("crate::util::rust_helper", "src/util.rs")],
        );
        let idx = usage_index(&[("src/util.rs", util), ("src/main.rs", main)]);
        let (u, _) = idx.find_usages("src/util.rs", "rust_helper").unwrap();
        assert!(u.iter().any(|x| x.file == "src/main.rs" && x.kind == "call"));
        // `util::Thing` path ref → namespace/module estimated usage of Thing
        let (t, _) = idx.find_usages("src/util.rs", "Thing").unwrap();
        assert!(t.iter().any(|x| x.file == "src/main.rs" && x.via == UsageVia::Namespace && x.estimated));
    }

    #[test]
    fn references_extraction_skips_declarations() {
        let f = analyze(
            Language::TypeScript,
            "import { a } from './x';\nexport function f(p: number) { const y = a + p; return y; }\nclass C { m() { return f(1); } }\n",
        );
        let names: Vec<&str> = f.references.iter().map(|r| r.name.as_str()).collect();
        // declarations must not appear as references
        assert!(!names.contains(&"f") || f.references.iter().all(|r| r.line != 2 || r.kind != "plain" || r.name != "f"));
        assert!(names.contains(&"a"));
        assert!(names.contains(&"p"));
        assert!(names.contains(&"y"));
        // the call f(1) inside class method is a call ref
        assert!(f.references.iter().any(|r| r.name == "f" && r.kind == "call"));
    }

    // ---- impact analysis ----

    /// Build a CodeIndex from (rel, lang, src) entries, resolving specifiers
    /// with the same resolvers the engine uses.
    fn impact_index(files: &[(&str, Language, &str)]) -> CodeIndex {
        let rels: Vec<String> = files.iter().map(|(r, _, _)| r.to_string()).collect();
        let exists = |r: &str| rels.iter().any(|x| x == r);
        let mut idx = CodeIndex::default();
        for (rel, lang, src) in files {
            let facts = analyze(*lang, src);
            let from = rel.to_string();
            let resolve = |spec: &str| match lang {
                Language::Rust => resolve_rust_use(spec, &from, &exists),
                _ => resolve_js_module(spec, &from, &exists),
            };
            idx.upsert(rel, *lang, facts, (1, 1), &resolve);
        }
        idx
    }

    #[test]
    fn file_impact_dependents_transitive_and_cycles() {
        let idx = impact_index(&[
            ("src/db.ts", Language::TypeScript, "export const pool = 1;\n"),
            ("src/svc.ts", Language::TypeScript, "import { pool } from './db';\nexport const svc = pool;\n"),
            ("src/ctrl.ts", Language::TypeScript, "import { svc } from './svc';\nexport const c = svc;\n"),
            ("src/route.ts", Language::TypeScript, "import { c } from './ctrl';\nexport const r = c;\n"),
            // cycle pair importing db too
            ("src/x.ts", Language::TypeScript, "import { pool } from './db';\nimport { y } from './y';\nexport const x = pool;\n"),
            ("src/y.ts", Language::TypeScript, "import { x } from './x';\nexport const y = x;\n"),
        ]);
        let imp = idx.file_impact("src/db.ts", "dependents", 4, 100).unwrap();
        let files: Vec<&str> = imp.items.iter().map(|i| i.file.as_str()).collect();
        // direct dependents at depth 1, transitive at depth 2+
        assert!(imp.items.iter().any(|i| i.file == "src/svc.ts" && i.depth == 1));
        assert!(imp.items.iter().any(|i| i.file == "src/x.ts" && i.depth == 1));
        assert!(imp.items.iter().any(|i| i.file == "src/ctrl.ts" && i.depth == 2));
        assert!(imp.items.iter().any(|i| i.file == "src/route.ts" && i.depth == 3));
        // cycle x<->y must not duplicate or loop forever
        assert_eq!(files.iter().filter(|f| **f == "src/x.ts").count(), 1);
        assert_eq!(files.iter().filter(|f| **f == "src/y.ts").count(), 1);
        // edge metadata explains the hop
        let svc = imp.items.iter().find(|i| i.file == "src/svc.ts").unwrap();
        assert_eq!(svc.via_spec, "./db");
        assert_eq!(svc.edge_file, "src/svc.ts");
        assert!(!svc.path.is_empty());
        // depth cap respected
        let shallow = idx.file_impact("src/db.ts", "dependents", 1, 100).unwrap();
        assert!(shallow.items.iter().all(|i| i.depth == 1));
        assert!(!shallow.items.iter().any(|i| i.file == "src/route.ts"));
        // dependencies direction walks the other way
        let deps = idx.file_impact("src/route.ts", "dependencies", 4, 100).unwrap();
        assert_eq!(deps.direction, "dependencies");
        assert!(deps.items.iter().any(|i| i.file == "src/ctrl.ts" && i.depth == 1));
        assert!(deps.items.iter().any(|i| i.file == "src/db.ts"));
        // unknown file → None
        assert!(idx.file_impact("src/nope.ts", "dependents", 3, 10).is_none());
    }

    #[test]
    fn symbol_impact_dependents_with_affected_symbols() {
        let idx = impact_index(&[
            ("src/util.ts", Language::TypeScript,
             "export function helper() { return 1; }\nexport function other() { return helper(); }\n"),
            ("src/app.ts", Language::TypeScript,
             "import { helper } from './util';\nexport function main() { return helper() + helper(); }\n"),
        ]);
        let imp = idx.symbol_impact("src/util.ts", "helper", "dependents", 3, 100).unwrap();
        assert_eq!(imp.direction, "dependents");
        // depth-1: two calls inside main() in app.ts + one inside other() in util.ts
        let d1: Vec<_> = imp.items.iter().filter(|i| i.depth == 1).collect();
        assert!(d1.iter().any(|i| i.file == "src/app.ts" && i.kind == "call" && !i.estimated));
        assert!(d1.iter().any(|i| i.file == "src/util.ts" && i.affected_symbol.as_deref() == Some("other")));
        // transitive: usages of `other` (affected symbol) appear at depth 2+
        // — other() has no callers here, but `main`'s usages would if called.
        // affected_symbol attribution is the key explainability feature.
        let main_hit = imp.items.iter().find(|i| i.file == "src/app.ts").unwrap();
        assert_eq!(main_hit.affected_symbol.as_deref(), Some("main"));
        assert_eq!(main_hit.via, UsageVia::Import);
        // unknown symbol → None
        assert!(idx.symbol_impact("src/util.ts", "nope", "dependents", 2, 10).is_none());
    }

    #[test]
    fn symbol_impact_dependencies_direction() {
        let idx = impact_index(&[
            ("src/util.ts", Language::TypeScript, "export function dep() { return 1; }\nexport const C = 2;\n"),
            ("src/app.ts", Language::TypeScript,
             "import { dep, C } from './util';\nexport function main() { return dep() + C; }\n"),
        ]);
        let imp = idx.symbol_impact("src/app.ts", "main", "dependencies", 2, 100).unwrap();
        assert_eq!(imp.direction, "dependencies");
        let names: Vec<&str> = imp.items.iter().map(|i| i.name.as_str()).collect();
        assert!(names.contains(&"dep"));
        assert!(names.contains(&"C"));
        let dep = imp.items.iter().find(|i| i.name == "dep").unwrap();
        assert_eq!(dep.file, "src/util.ts");
        assert_eq!(dep.kind, "depends-on");
        assert_eq!(dep.via, UsageVia::Import);
        assert!(!dep.estimated);
        assert!(dep.line > 0); // definition line reported
    }

    #[test]
    fn symbol_impact_rust_and_estimated_namespace() {
        let idx = impact_index(&[
            ("src/util.rs", Language::Rust, "pub fn rust_helper() -> i32 { 7 }\n"),
            ("src/main.rs", Language::Rust,
             "mod util;\nuse crate::util::rust_helper;\nfn main() { let _ = rust_helper(); let _ = util::rust_helper(); }\n"),
        ]);
        let imp = idx.symbol_impact("src/util.rs", "rust_helper", "dependents", 2, 100).unwrap();
        assert!(imp.items.iter().any(|i| i.file == "src/main.rs" && !i.estimated));
        assert!(imp.items.iter().any(|i| i.file == "src/main.rs" && i.estimated && i.via == UsageVia::Namespace));
    }

    #[test]
    fn impact_respects_limits_and_dedups() {
        // star topology: many files import root — limit must cap items.
        let mut files: Vec<(String, Language, String)> = vec![(
            "src/root.ts".into(),
            Language::TypeScript,
            "export const v = 1;\n".into(),
        )];
        for i in 0..30 {
            files.push((
                format!("src/u{i}.ts"),
                Language::TypeScript,
                format!("import {{ v }} from './root';\nexport const x{i} = v;\n"),
            ));
        }
        let refs: Vec<(&str, Language, &str)> = files
            .iter()
            .map(|(r, l, s)| (r.as_str(), *l, s.as_str()))
            .collect();
        let idx = impact_index(&refs);
        let imp = idx.file_impact("src/root.ts", "dependents", 3, 10).unwrap();
        assert_eq!(imp.items.len(), 10);
        assert!(imp.truncated);
        // symbol impact on `v`: each importer references v once
        let simp = idx.symbol_impact("src/root.ts", "v", "dependents", 1, 100).unwrap();
        assert!(simp.items.iter().all(|i| i.depth == 1));
        assert!(simp.items.len() >= 30);
    }

    // ---- incremental indexing tests ----

    fn rels_exists(rels: &[&str]) -> impl Fn(&str) -> bool {
        let set: std::collections::HashSet<String> = rels.iter().map(|s| s.to_string()).collect();
        move |r: &str| set.contains(r)
    }

    fn index_from_files(files: &[(&str, Language, &str)]) -> CodeIndex {
        let rels: Vec<&str> = files.iter().map(|(r, _, _)| *r).collect();
        let exists = rels_exists(&rels);
        let mut idx = CodeIndex::default();
        for (rel, lang, src) in files {
            let facts = analyze(*lang, src);
            let from = rel.to_string();
            let resolve = |spec: &str| match lang {
                Language::Rust => resolve_rust_use(spec, &from, &exists),
                _ => resolve_js_module(spec, &from, &exists),
            };
            idx.upsert(rel, *lang, facts, (1, 1), &resolve);
        }
        idx
    }

    fn query_all_usages(idx: &CodeIndex) -> Vec<(String, String, Vec<String>)> {
        let mut out = Vec::new();
        for (f, n, _) in idx.usage_index.as_ref().unwrap().defs() {
            let (usages, _) = idx.find_usages(f, n).unwrap_or_default();
            let files: Vec<String> = usages.iter().map(|u| u.file.clone()).collect();
            out.push((f.to_string(), n.to_string(), files));
        }
        out.sort();
        out
    }

    #[test]
    fn incremental_upsert_matches_full_rebuild() {
        let base = vec![
            ("src/db.ts", Language::TypeScript, "export const pool = 1;\n"),
            ("src/svc.ts", Language::TypeScript, "import { pool } from './db';\nexport const svc = pool;\n"),
            ("src/ctrl.ts", Language::TypeScript, "import { svc } from './svc';\nexport const c = svc;\n"),
        ];
        let full = index_from_files(&base);

        // Now build incrementally: start empty, add one file at a time.
        let mut inc = CodeIndex::default();
        let rels: Vec<&str> = base.iter().map(|(r, _, _)| *r).collect();
        let exists = rels_exists(&rels);
        for (rel, lang, src) in &base {
            let facts = analyze(*lang, src);
            let from = rel.to_string();
            let resolve = |spec: &str| match lang {
                Language::Rust => resolve_rust_use(spec, &from, &exists),
                _ => resolve_js_module(spec, &from, &exists),
            };
            inc.upsert(rel, *lang, facts, (1, 1), &resolve);
        }
        let inc_results = query_all_usages(&inc);
        assert_eq!(query_all_usages(&full), inc_results, "incremental build must match full rebuild");
    }

    #[test]
    fn incremental_remove_matches_full_rebuild() {
        let base = vec![
            ("src/db.ts", Language::TypeScript, "export const pool = 1;\n"),
            ("src/svc.ts", Language::TypeScript, "import { pool } from './db';\nexport const svc = pool;\n"),
            ("src/ctrl.ts", Language::TypeScript, "import { svc } from './svc';\nexport const c = svc;\n"),
        ];
        let _full = index_from_files(&base);

        // Build incrementally then remove db.ts — results must match full index without db.ts.
        let mut inc = index_from_files(&base);
        inc.remove("src/db.ts");
        let inc_results = query_all_usages(&inc);

        let without_db = vec![
            ("src/svc.ts", Language::TypeScript, "import { pool } from './db';\nexport const svc = pool;\n"),
            ("src/ctrl.ts", Language::TypeScript, "import { svc } from './svc';\nexport const c = svc;\n"),
        ];
        let expected = index_from_files(&without_db);
        let expected_results = query_all_usages(&expected);
        assert_eq!(inc_results, expected_results, "remove must match full rebuild without file");
    }

    #[test]
    fn incremental_add_matches_full_rebuild() {
        let initial = vec![
            ("src/db.ts", Language::TypeScript, "export const pool = 1;\n"),
            ("src/svc.ts", Language::TypeScript, "import { pool } from './db';\nexport const svc = pool;\n"),
        ];
        let mut inc = index_from_files(&initial);

        // Add ctrl.ts incrementally
        let rels: Vec<&str> = vec!["src/db.ts", "src/svc.ts", "src/ctrl.ts"];
        let exists = rels_exists(&rels);
        let facts = analyze(Language::TypeScript, "import { svc } from './svc';\nexport const c = svc;\n");
        let from = "src/ctrl.ts".to_string();
        let resolve = |spec: &str| resolve_js_module(spec, &from, &exists);
        inc.upsert("src/ctrl.ts", Language::TypeScript, facts, (1, 1), &resolve);

        let full = index_from_files(&[
            ("src/db.ts", Language::TypeScript, "export const pool = 1;\n"),
            ("src/svc.ts", Language::TypeScript, "import { pool } from './db';\nexport const svc = pool;\n"),
            ("src/ctrl.ts", Language::TypeScript, "import { svc } from './svc';\nexport const c = svc;\n"),
        ]);
        assert_eq!(query_all_usages(&inc), query_all_usages(&full));
    }

    #[test]
    fn incremental_change_propagates_to_dependents() {
        // db.ts exports `pool`. svc.ts imports `pool` and re-exports as `svc`.
        // Change db.ts to export `pool2` instead of `pool` — svc.ts binding must break.
        let initial = vec![
            ("src/db.ts", Language::TypeScript, "export const pool = 1;\n"),
            ("src/svc.ts", Language::TypeScript, "import { pool } from './db';\nexport const svc = pool;\n"),
        ];
        let mut inc = index_from_files(&initial);

        // Before change: svc.ts usage of pool should resolve
        let before = inc.find_usages("src/db.ts", "pool").unwrap();
        assert!(before.0.iter().any(|u| u.file == "src/svc.ts"));

        // After change: db.ts no longer exports `pool`, svc.ts binding is stale.
        // Re-upsert db.ts — this marks the index dirty and refreshes on next query.
        let rels: Vec<&str> = vec!["src/db.ts", "src/svc.ts"];
        let exists = rels_exists(&rels);
        let facts = analyze(Language::TypeScript, "export const pool2 = 1;\n");
        let from = "src/db.ts".to_string();
        let resolve = |spec: &str| resolve_js_module(spec, &from, &exists);
        inc.upsert("src/db.ts", Language::TypeScript, facts, (1, 1), &resolve);

        // `pool` is no longer defined — find_usages returns None.
        assert!(inc.find_usages("src/db.ts", "pool").is_none());
        // `pool2` is defined but nothing uses it yet.
        let pool2 = inc.find_usages("src/db.ts", "pool2").unwrap();
        assert_eq!(pool2.0.len(), 0);
    }

    // ---- shadowed / same-name symbol tests ----

    #[test]
    fn same_name_different_files_separate_defs() {
        // Two files exporting the same name — separate def entries per file.
        let a = analyze(Language::TypeScript, "export const x = 1;\n");
        let b = analyze(Language::TypeScript, "export const x = 2;\n");
        let views: Vec<(&str, &FileFacts)> = vec![("src/a.ts", &a), ("src/b.ts", &b)];
        let idx = UsageIndex::build(&views);
        let defs_a: Vec<_> = idx.defs().filter(|(f, n, _)| *f == "src/a.ts" && *n == "x").collect();
        let defs_b: Vec<_> = idx.defs().filter(|(f, n, _)| *f == "src/b.ts" && *n == "x").collect();
        assert_eq!(defs_a.len(), 1);
        assert_eq!(defs_b.len(), 1);
        // Cross-file usage of x from either file finds only that file's defs.
        let (ua, _) = idx.find_usages("src/a.ts", "x").unwrap();
        assert!(ua.iter().all(|u| u.file == "src/a.ts"));
    }

    #[test]
    fn defs_includes_shadowed_candidates_when_present() {
        // When the same local name is defined more than once in a file
        // (rare but possible via overlapping export/symbol rows), defs() yields
        // all of them. find_usages then flags same-file refs as estimated.
        let src = "export const y = 1;\nconsole.log(y);\n";
        let facts = analyze(Language::TypeScript, src);
        let views: Vec<(&str, &FileFacts)> = vec![("src/a.ts", &facts)];
        let idx = UsageIndex::build(&views);
        let defs: Vec<_> = idx.defs().filter(|(f, n, _)| *f == "src/a.ts" && *n == "y").collect();
        assert_eq!(defs.len(), 1, "single def for y");
        let (usages, _) = idx.find_usages("src/a.ts", "y").unwrap();
        assert!(usages.iter().any(|u| !u.estimated), "unambiguous ref not estimated");
    }

    #[test]
    fn unambiguous_single_def_not_estimated() {
        // Single definition — same-file refs are not estimated.
        let src = "export const z = 1;\nconsole.log(z);\n";
        let facts = analyze(Language::TypeScript, src);
        let views: Vec<(&str, &FileFacts)> = vec![("src/a.ts", &facts)];
        let idx = UsageIndex::build(&views);
        let (usages, _) = idx.find_usages("src/a.ts", "z").unwrap();
        assert!(usages.iter().any(|u| !u.estimated), "unambiguous ref should not be estimated: {:?}", usages);
    }

    #[test]
    fn code_usages_rpc_incremental_consistency() {
        // Simulates the engine path: CodeIndex::find_usages uses cached index.
        let idx = index_from_files(&[
            ("src/mod.ts", Language::TypeScript, "export const k = 42;\n"),
            ("src/use.ts", Language::TypeScript, "import { k } from './mod';\nconsole.log(k);\n"),
        ]);
        let (u1, _) = idx.find_usages("src/mod.ts", "k").unwrap();
        assert!(u1.iter().any(|u| u.file == "src/use.ts" && !u.estimated));

        // Change mod.ts — index is marked dirty and refreshed on next query.
        let rels: Vec<&str> = vec!["src/mod.ts", "src/use.ts"];
        let exists = rels_exists(&rels);
        let facts = analyze(Language::TypeScript, "export const k2 = 42;\n");
        let from = "src/mod.ts".to_string();
        let resolve = |spec: &str| resolve_js_module(spec, &from, &exists);
        // Need mutable access — rebuild a fresh index to simulate the change.
        let mut idx2 = index_from_files(&[
            ("src/mod.ts", Language::TypeScript, "export const k = 42;\n"),
            ("src/use.ts", Language::TypeScript, "import { k } from './mod';\nconsole.log(k);\n"),
        ]);
        idx2.upsert(
            "src/mod.ts",
            Language::TypeScript,
            facts,
            (1, 1),
            &resolve,
        );
        // `k` no longer exists in mod.ts.
        assert!(idx2.find_usages("src/mod.ts", "k").is_none());
    }

    // ---- differential UsageIndex verification (incremental vs full rebuild) ----

    use std::collections::BTreeMap;

    fn build_full_from_map(files: &BTreeMap<String, (Language, String)>) -> CodeIndex {
        let rels: HashSet<String> = files.keys().cloned().collect();
        let exists = |r: &str| rels.contains(r);
        let mut idx = CodeIndex::default();
        for (rel, (lang, src)) in files {
            let facts = analyze(*lang, src);
            let resolve = |spec: &str| match lang {
                Language::Rust => resolve_rust_use(spec, rel, &exists),
                _ => resolve_js_module(spec, rel, &exists),
            };
            idx.upsert(rel, *lang, facts, (1, 1), &resolve);
        }
        idx
    }

    fn reresolve_against(
        idx: &mut CodeIndex,
        files: &BTreeMap<String, (Language, String)>,
    ) {
        let rels: HashSet<String> = files.keys().cloned().collect();
        let exists = |r: &str| rels.contains(r);
        let resolver = |rel: &str, lang: Language, spec: &str| match lang {
            Language::Rust => resolve_rust_use(spec, rel, &exists),
            _ => resolve_js_module(spec, rel, &exists),
        };
        idx.reresolve_all(&resolver);
    }

    fn push_symbol_impact_snapshot(
        out: &mut Vec<String>,
        label: &str,
        rel: &str,
        sym: &str,
        impact: Option<SymbolImpact>,
    ) {
        match impact {
            None => out.push(format!("simpact|{label}|{rel}|{sym}|none")),
            Some(imp) => {
                out.push(format!(
                    "simpact|{label}|{rel}|{sym}|{}|total={}|truncated={}|expansions={}",
                    imp.direction, imp.total, imp.truncated, imp.expansions
                ));
                let mut rows: Vec<String> = imp
                    .items
                    .iter()
                    .map(|it| {
                        format!(
                            "sitem|{label}|{rel}|{sym}|{}|{}|{}|{}|{:?}|{}|{}|{}|{}|{}|{}",
                            it.file,
                            it.name,
                            it.line,
                            it.kind,
                            it.via,
                            it.estimated,
                            it.depth,
                            it.affected_symbol.clone().unwrap_or_default(),
                            it.affected_kind.clone().unwrap_or_default(),
                            it.affected_line,
                            it.path.join(">"),
                        )
                    })
                    .collect();
                rows.sort();
                out.extend(rows);
            }
        }
    }

    fn push_file_impact_snapshot(
        out: &mut Vec<String>,
        label: &str,
        rel: &str,
        dir: &str,
        impact: Option<FileImpact>,
    ) {
        match impact {
            None => out.push(format!("fimpact|{label}|{rel}|{dir}|none")),
            Some(imp) => {
                out.push(format!(
                    "fimpact|{label}|{rel}|{dir}|{}|total={}|truncated={}|max_depth={}",
                    imp.direction, imp.total, imp.truncated, imp.max_depth_reached
                ));
                let mut rows: Vec<String> = imp
                    .items
                    .iter()
                    .map(|it| {
                        format!(
                            "fitem|{label}|{rel}|{dir}|{}|{}|{}|{}|{}|{}|{}",
                            it.file,
                            it.depth,
                            it.edge_file,
                            it.via_spec,
                            it.via_kind,
                            it.via_line,
                            it.path.join(">"),
                        )
                    })
                    .collect();
                rows.sort();
                out.extend(rows);
            }
        }
    }

    /// Canonical, order-independent snapshot of everything observable from a
    /// `CodeIndex` through the usage/impact APIs plus the internal per-file
    /// structures the incremental path maintains.
    fn snapshot_index(idx: &CodeIndex) -> Vec<String> {
        let ui = idx
            .usage_index
            .as_ref()
            .expect("usage index initialized");
        let mut out: Vec<String> = Vec::new();

        let mut defs: Vec<String> = ui
            .defs()
            .map(|(f, n, d)| {
                format!(
                    "def|{}|{}|{}|{}|{}",
                    f, n, d.local, d.exported, d.scope_depth
                )
            })
            .collect();
        defs.sort();
        out.extend(defs);

        let mut refs: Vec<String> = ui
            .refs
            .iter()
            .flat_map(|(f, rs)| {
                rs.iter().map(move |r| {
                    format!(
                        "ref|{}|{}|{}|{}|{}|{}",
                        f,
                        r.name,
                        r.line,
                        r.kind,
                        r.via.clone().unwrap_or_default(),
                        r.scope_depth
                    )
                })
            })
            .collect();
        refs.sort();
        out.extend(refs);

        let mut mrefs: Vec<String> = ui
            .member_refs
            .iter()
            .flat_map(|(f, members)| {
                members.iter().flat_map(move |((via, name), locs)| {
                    locs.iter().map(move |(line, kind)| {
                        format!("mref|{}|{}|{}|{}|{}", f, via, name, line, kind)
                    })
                })
            })
            .collect();
        mrefs.sort();
        out.extend(mrefs);

        let mut binds: Vec<String> = ui
            .bindings
            .iter()
            .flat_map(|(f, bs)| {
                bs.iter().map(move |(local, bt)| {
                    format!(
                        "bind|{}|{}|{}|{}|{:?}|{}|{}",
                        f, local, bt.file, bt.name, bt.via, bt.estimated, bt.namespace
                    )
                })
            })
            .collect();
        binds.sort();
        out.extend(binds);

        let mut reexports: Vec<String> = ui
            .reexports
            .iter()
            .map(|((f, n), (sf, sn))| format!("reexport|{}|{}|{}|{}", f, n, sf, sn))
            .collect();
        reexports.sort();
        out.extend(reexports);

        let mut rev_reexports: Vec<String> = ui
            .rev_reexports
            .iter()
            .flat_map(|((sf, sn), owners)| {
                owners
                    .iter()
                    .map(move |(f, n)| format!("rev-reexport|{}|{}|{}|{}", sf, sn, f, n))
            })
            .collect();
        rev_reexports.sort();
        rev_reexports.dedup();
        out.extend(rev_reexports);

        let mut stars: Vec<String> = ui
            .stars_by_file
            .iter()
            .flat_map(|(f, srcs)| srcs.iter().map(move |s| format!("star|{}|{}", f, s)))
            .collect();
        stars.sort();
        out.extend(stars);

        let mut importers: Vec<String> = ui
            .importers
            .iter()
            .flat_map(|(target, set)| {
                set.iter().map(move |f| format!("importer|{}|{}", target, f))
            })
            .collect();
        importers.sort();
        out.extend(importers);

        let mut edges: Vec<String> = idx
            .edges()
            .into_iter()
            .map(|(a, b)| format!("edge|{}|{}", a, b))
            .collect();
        edges.sort();
        out.extend(edges);

        let mut def_keys: Vec<(String, String)> = ui
            .defs()
            .map(|(f, n, _)| (f.to_string(), n.to_string()))
            .collect();
        def_keys.sort();
        def_keys.dedup();
        for (file, name) in &def_keys {
            match idx.find_usages(file, name) {
                Some((usages, total)) => {
                    out.push(format!("usage|{}|{}|total={}", file, name, total));
                    for u in usages {
                        out.push(format!(
                            "uitem|{}|{}|{}|{}|{}|{}|{:?}|{}",
                            file, name, u.file, u.line, u.name, u.kind, u.via, u.estimated
                        ));
                    }
                }
                None => out.push(format!("usage|{}|{}|none", file, name)),
            }
            for dir in ["dependents", "dependencies"] {
                push_symbol_impact_snapshot(
                    &mut out,
                    "snap",
                    file,
                    name,
                    idx.symbol_impact(file, name, dir, 2, 100),
                );
            }
        }

        let mut files: Vec<String> = idx.files.keys().cloned().collect();
        files.sort();
        for file in &files {
            for dir in ["dependents", "dependencies"] {
                push_file_impact_snapshot(
                    &mut out,
                    "snap",
                    file,
                    dir,
                    idx.file_impact(file, dir, 3, 100),
                );
            }
        }
        out
    }

    struct DiffHarness {
        files: BTreeMap<String, (Language, String)>,
        inc: CodeIndex,
        checks: usize,
    }

    impl DiffHarness {
        fn new(entries: &[(&str, Language, &str)]) -> Self {
            let mut files = BTreeMap::new();
            for (rel, lang, src) in entries {
                files.insert(rel.to_string(), (*lang, src.to_string()));
            }
            let inc = build_full_from_map(&files);
            assert_eq!(inc.full_usage_rebuilds, 1, "initial build");
            Self { files, inc, checks: 0 }
        }

        fn apply_upsert(&mut self, rel: &str, lang: Language, src: &str) {
            self.files.insert(rel.to_string(), (lang, src.to_string()));
            let rels: HashSet<String> = self.files.keys().cloned().collect();
            let exists = |r: &str| rels.contains(r);
            let facts = analyze(lang, src);
            let resolve = |spec: &str| match lang {
                Language::Rust => resolve_rust_use(spec, rel, &exists),
                _ => resolve_js_module(spec, rel, &exists),
            };
            self.inc.upsert(rel, lang, facts, (1, 1), &resolve);
        }

        fn assert_equivalent(&mut self, label: &str) {
            self.checks += 1;
            let full = build_full_from_map(&self.files);
            let inc_snap = snapshot_index(&self.inc);
            let full_snap = snapshot_index(&full);
            if inc_snap != full_snap {
                let a: HashSet<&String> = inc_snap.iter().collect();
                let b: HashSet<&String> = full_snap.iter().collect();
                let only_inc: Vec<_> = inc_snap.iter().filter(|x| !b.contains(*x)).take(12).collect();
                let only_full: Vec<_> = full_snap.iter().filter(|x| !a.contains(*x)).take(12).collect();
                panic!(
                    "incremental != full rebuild after {label}\nonly incremental: {only_inc:#?}\nonly full: {only_full:#?}"
                );
            }
            assert_eq!(
                self.inc.full_usage_rebuilds, 1,
                "{label}: incremental path must not trigger a full UsageIndex rebuild"
            );
        }

        fn modify(&mut self, rel: &str, lang: Language, src: &str, label: &str) {
            self.apply_upsert(rel, lang, src);
            self.assert_equivalent(label);
        }

        fn add(&mut self, rel: &str, lang: Language, src: &str, label: &str) {
            self.apply_upsert(rel, lang, src);
            reresolve_against(&mut self.inc, &self.files);
            self.assert_equivalent(label);
        }

        fn remove(&mut self, rel: &str, label: &str) {
            self.files.remove(rel);
            self.inc.remove(rel);
            reresolve_against(&mut self.inc, &self.files);
            self.assert_equivalent(label);
        }

        fn rename(&mut self, old: &str, new: &str, label: &str) {
            let (lang, src) = self.files.remove(old).expect("rename source exists");
            self.apply_upsert(new, lang, &src);
            self.inc.remove(old);
            reresolve_against(&mut self.inc, &self.files);
            self.assert_equivalent(label);
        }
    }

    fn differential_base() -> Vec<(&'static str, Language, &'static str)> {
        vec![
            (
                "src/util.ts",
                Language::TypeScript,
                "export function helper(x: number): number { return x + 1; }\nexport const pool = 1;\nexport default function boot() { return helper(1); }\n",
            ),
            (
                "src/service.ts",
                Language::TypeScript,
                "import { helper, pool } from './util';\nexport function run(x: number) { return helper(x) + pool; }\n",
            ),
            (
                "src/reexport.ts",
                Language::TypeScript,
                "export { helper as help } from './util';\nexport * from './util';\n",
            ),
            (
                "src/consumer.ts",
                Language::TypeScript,
                "import { help } from './reexport';\nexport const value = help(2);\n",
            ),
            (
                "src/ns.ts",
                Language::TypeScript,
                "import * as u from './util';\nexport const nsValue = u.helper(3) + u.pool;\n",
            ),
            (
                "src/pending.ts",
                Language::TypeScript,
                "import { extra } from './added';\nexport const pending = extra;\n",
            ),
            (
                "src/cycle-a.ts",
                Language::TypeScript,
                "import { b } from './cycle-b';\nexport const a = b;\n",
            ),
            (
                "src/cycle-b.ts",
                Language::TypeScript,
                "import { a } from './cycle-a';\nexport const b = a;\n",
            ),
            (
                "src/rslib.rs",
                Language::Rust,
                "pub fn rust_helper() -> i32 { 7 }\npub const RUST_POOL: i32 = 1;\n",
            ),
            (
                "src/rsmain.rs",
                Language::Rust,
                "use crate::rslib::rust_helper;\nuse crate::rslib::*;\nfn main() { let _ = rust_helper(); let _ = RUST_POOL; }\n",
            ),
        ]
    }

    #[test]
    fn differential_single_file_modification_matches_full_rebuild() {
        let mut h = DiffHarness::new(&differential_base());
        h.assert_equivalent("initial base");
        h.modify(
            "src/util.ts",
            Language::TypeScript,
            "export function helper(x: number): number { return x + 2; }\nexport const pool = 4;\nexport const fresh = 9;\n",
            "single-file modification (defs/exports/refs)",
        );
        h.modify(
            "src/rslib.rs",
            Language::Rust,
            "pub fn rust_helper() -> i32 { 9 }\npub fn second() -> i32 { rust_helper() }\n",
            "single-file modification (Rust)",
        );
        h.modify(
            "src/cycle-a.ts",
            Language::TypeScript,
            "import { b } from './cycle-b';\nexport const a = b + 1;\nexport const a2 = a;\n",
            "single-file modification (cycle member)",
        );
    }

    #[test]
    fn differential_add_delete_rename_move_match_full_rebuild() {
        let mut h = DiffHarness::new(&differential_base());
        h.add(
            "src/added.ts",
            Language::TypeScript,
            "export const extra = 10;\n",
            "file addition resolves pending import",
        );
        h.add(
            "src/extra-user.ts",
            Language::TypeScript,
            "import { extra } from './added';\nexport const used = extra + 1;\n",
            "file addition with importer",
        );
        h.remove("src/added.ts", "file deletion invalidates dependents");
        h.add(
            "src/added.ts",
            Language::TypeScript,
            "export const extra = 20;\nexport const other = 2;\n",
            "file re-addition with changed exports",
        );
        h.rename("src/added.ts", "src/renamed.ts", "file rename");
        h.modify(
            "src/pending.ts",
            Language::TypeScript,
            "import { extra } from './renamed';\nexport const pending = extra;\n",
            "importer updated after rename",
        );
        h.rename("src/renamed.ts", "src/lib/moved.ts", "file move");
        h.modify(
            "src/extra-user.ts",
            Language::TypeScript,
            "import { extra } from './lib/moved';\nexport const used = extra + 1;\n",
            "nested importer updated after move",
        );
        h.remove(
            "src/lib/moved.ts",
            "delete moved file leaves local imports unresolved",
        );
    }

    #[test]
    fn differential_import_export_reexport_changes_match_full_rebuild() {
        let mut h = DiffHarness::new(&differential_base());
        // Import binding changes (named alias, default, namespace, dropped import).
        h.modify(
            "src/service.ts",
            Language::TypeScript,
            "import { pool as poolCount } from './util';\nexport function run(x: number) { return poolCount + x; }\n",
            "import statement change",
        );
        h.modify(
            "src/ns.ts",
            Language::TypeScript,
            "import * as core from './util';\nexport const nsValue = core.helper(5) + core.pool;\n",
            "namespace import alias change",
        );
        // Export declaration changes in the definition file.
        h.modify(
            "src/util.ts",
            Language::TypeScript,
            "function helper(x: number): number { return x + 1; }\nexport { helper as renamedHelper };\nexport const pool = 1;\n",
            "export alias change",
        );
        // Re-export chain changes: target file, alias and star re-export.
        h.modify(
            "src/reexport.ts",
            Language::TypeScript,
            "export { helper as help } from './service';\n",
            "re-export target change and star removal",
        );
        h.modify(
            "src/reexport.ts",
            Language::TypeScript,
            "export { run as help } from './service';\n",
            "re-export alias change",
        );
        h.modify(
            "src/consumer.ts",
            Language::TypeScript,
            "import { help as execute } from './reexport';\nexport const value = execute(2);\n",
            "consumer import binding after re-export change",
        );
        // Cyclic re-export chain and cyclic imports.
        h.modify(
            "src/cycle-a.ts",
            Language::TypeScript,
            "export { b as a } from './cycle-b';\n",
            "cyclic re-export A",
        );
        h.modify(
            "src/cycle-b.ts",
            Language::TypeScript,
            "export { a as b } from './cycle-a';\n",
            "cyclic re-export B",
        );
        h.modify(
            "src/cycle-b.ts",
            Language::TypeScript,
            "import { a } from './cycle-a';\nexport const b = a;\nexport const b2 = b;\n",
            "cyclic imports after re-export change",
        );
        // Rust glob/named imports after changing the defining file.
        h.modify(
            "src/rslib.rs",
            Language::Rust,
            "pub fn rust_helper() -> i32 { 11 }\npub fn RUST_POOL() -> i32 { 1 }\n",
            "Rust export change with glob import",
        );
    }

    #[test]
    fn differential_multiple_and_rapid_changes_match_full_rebuild() {
        let mut h = DiffHarness::new(&differential_base());
        // Multiple simultaneous changes: no intermediate assertion until all
        // changes have been applied.
        h.apply_upsert(
            "src/util.ts",
            Language::TypeScript,
            "export const pool = 3;\nexport function helper(x: number) { return x * 2; }\nexport const added = 5;\n",
        );
        h.apply_upsert(
            "src/service.ts",
            Language::TypeScript,
            "import { helper, added } from './util';\nexport const run = helper(1) + added;\n",
        );
        h.apply_upsert(
            "src/reexport.ts",
            Language::TypeScript,
            "export { helper as help, added } from './util';\nexport * from './util';\n",
        );
        h.files.remove("src/cycle-b.ts");
        h.inc.remove("src/cycle-b.ts");
        h.apply_upsert(
            "src/cycle-a.ts",
            Language::TypeScript,
            "export const a = 42;\n",
        );
        h.apply_upsert(
            "src/fresh-one.ts",
            Language::TypeScript,
            "import { run } from './service';\nexport const fr = run;\n",
        );
        h.apply_upsert(
            "src/fresh-two.ts",
            Language::TypeScript,
            "import { help } from './reexport';\nexport const ft = help(4);\n",
        );
        reresolve_against(&mut h.inc, &h.files);
        h.assert_equivalent("multiple simultaneous changes");

        // Rapid successive changes to the same file without forcing a rebuild.
        for i in 0..12 {
            let src = format!(
                "export function helper(x: number) {{ return x + {i}; }}\nexport const pool = {i};\nexport const fresh{i} = helper({i});\n"
            );
            h.apply_upsert("src/util.ts", Language::TypeScript, &src);
        }
        h.assert_equivalent("rapid successive changes");
        assert!(
            h.inc.incremental_usage_updates >= 20,
            "expected per-file updates, got {}",
            h.inc.incremental_usage_updates
        );
        assert_eq!(h.inc.full_usage_rebuilds, 1);

        // Explicit full-rebuild fallback must produce the same observable state.
        let before = snapshot_index(&h.inc);
        h.inc.rebuild_usage_index();
        assert_eq!(before, snapshot_index(&h.inc));
        assert_eq!(h.inc.full_usage_rebuilds, 2);
        h.checks += 1;
    }

    // ---- nested symbol extraction (SIG remediation stage 2) ----

    #[test]
    fn rust_extracts_impl_methods_trait_items_and_nested_fns() {
        let src = r#"
pub struct SharedType;
impl SharedType {
    pub fn new() -> Self { SharedType }
    fn helper(&self) {}
}
trait Greeter {
    fn greet(&self) -> &'static str;
}
impl Greeter for SharedType {
    fn greet(&self) -> &'static str { "hi" }
}
fn outer() {
    fn inner() -> i32 { 1 }
    inner();
}
"#;
        let f = analyze(Language::Rust, src);
        let names: Vec<(&str, &str, Option<&str>)> = f
            .symbols
            .iter()
            .map(|s| (s.name.as_str(), s.kind.as_str(), s.qualified.as_deref()))
            .collect();
        // impl methods
        assert!(names.contains(&("new", "method", Some("SharedType::new"))));
        assert!(names.contains(&("helper", "method", Some("SharedType::helper"))));
        // trait signature + trait impl method
        assert!(names.contains(&("greet", "method", Some("Greeter::greet"))));
        assert!(names.contains(&("greet", "method", Some("SharedType::greet"))));
        // nested fn
        assert!(names.contains(&("inner", "function", Some("outer::inner"))));
        assert!(names.contains(&("outer", "function", None)));
    }

    #[test]
    fn rust_cfg_test_module_marks_symbols_and_imports() {
        let src = r#"
use crate::prod::thing;

#[cfg(test)]
mod tests {
    use crate::prod::other;

    #[test]
    fn it_works() {
        thing();
        other();
    }
}

#[test]
fn standalone_test() {}
"#;
        let f = analyze(Language::Rust, src);
        // The in-test `use` is flagged; the top-level one is not.
        let test_import = f
            .imports
            .iter()
            .find(|i| i.spec == "crate::prod::other")
            .expect("inner use missing");
        assert!(test_import.test_scope);
        let prod_import = f
            .imports
            .iter()
            .find(|i| i.spec == "crate::prod::thing")
            .expect("outer use missing");
        assert!(!prod_import.test_scope);
        // Test-module symbols are flagged.
        let it_works = f.symbols.iter().find(|s| s.name == "it_works").expect("test fn missing");
        assert!(it_works.test_scope);
        assert_eq!(it_works.qualified.as_deref(), Some("tests::it_works"));
        let tests_mod = f.symbols.iter().find(|s| s.name == "tests").expect("mod missing");
        assert_eq!(tests_mod.kind, "module");
        assert!(tests_mod.test_scope);
        // A bare `#[test]` fn at top level is also test-scoped (attribute is a
        // preceding sibling in tree-sitter-rust).
        let standalone = f.symbols.iter().find(|s| s.name == "standalone_test").expect("standalone missing");
        assert!(standalone.test_scope);
    }

    #[test]
    fn rust_qualified_paths_become_path_imports() {
        let src = r#"
fn f() {
    let _ = other_crate::thing::do_thing();
    let _ = crate::local::helper();
    let _ = std::vec::Vec::<u8>::new();
}
"#;
        let f = analyze(Language::Rust, src);
        let path_specs: Vec<&str> = f
            .imports
            .iter()
            .filter(|i| i.kind == "path")
            .map(|i| i.spec.as_str())
            .collect();
        assert!(path_specs.contains(&"other_crate::thing::do_thing"));
        assert!(path_specs.contains(&"crate::local::helper"));
        // `use` declarations must not double-emit path specs: the use tree is
        // skipped entirely, so `crate::a::b::C` appears only as a `use` import
        // while the call-site path `crate::a::b::C::new` is a separate `path`.
        let src2 = "use crate::a::b::C;\nfn f() { let _ = crate::a::b::C::new(); }\n";
        let f2 = analyze(Language::Rust, src2);
        let use_specs: Vec<&str> = f2.imports.iter().filter(|i| i.kind == "use").map(|i| i.spec.as_str()).collect();
        assert_eq!(use_specs, vec!["crate::a::b::C"]);
        let path_specs: Vec<&str> = f2.imports.iter().filter(|i| i.kind == "path").map(|i| i.spec.as_str()).collect();
        assert_eq!(path_specs, vec!["crate::a::b::C::new"]);
    }

    #[test]
    fn js_extracts_class_methods_nested_fns_and_arrows() {
        let src = r#"
export class Service {
    constructor(private dep: Dep) {}
    async run() { return this.dep.go(); }
    static create() { return new Service(new Dep()); }
}
function outer() {
    function inner() { return 1; }
    return inner();
}
const handler = async (ev) => { return ev; };
const obj = { method() { return 1; }, prop: 2 };
export const api = { call() { return handler(); } };
"#;
        let f = analyze(Language::TypeScript, src);
        let names: Vec<(&str, &str, Option<&str>)> = f
            .symbols
            .iter()
            .map(|s| (s.name.as_str(), s.kind.as_str(), s.qualified.as_deref()))
            .collect();
        assert!(names.contains(&("run", "method", Some("Service::run"))));
        assert!(names.contains(&("create", "method", Some("Service::create"))));
        assert!(names.contains(&("inner", "function", Some("outer::inner"))));
        assert!(names.contains(&("handler", "function", None)));
        assert!(names.contains(&("method", "method", Some("obj::method"))));
        assert!(names.contains(&("call", "method", Some("api::call"))));
        assert!(names.contains(&("Service", "class", None)));
        // exported class methods inherit the export context
        let run = f.symbols.iter().find(|s| s.name == "run").unwrap();
        assert!(run.exported);
    }

    #[test]
    fn js_destructuring_and_plain_vars_do_not_crash() {
        let src = "const { a, b } = obj;\nlet [x, y] = pair;\nconst n = 42;\n";
        let f = analyze(Language::JavaScript, src);
        let names: Vec<&str> = f.symbols.iter().map(|s| s.name.as_str()).collect();
        assert!(names.contains(&"n"));
        assert!(!names.contains(&"a") || f.symbols.iter().any(|s| s.name == "a" && s.kind == "variable"));
    }
}
