/* ------------------------------------------------------------------ */
/* Local Monaco setup                                                  */
/*                                                                     */
/* Bundles Monaco with Vite workers instead of loading from a CDN, so   */
/* the desktop IDE works offline. Also registers lightweight syntax     */
/* support for popular languages not shipped in Monaco's basic set.     */
/* ------------------------------------------------------------------ */

import * as monaco from "monaco-editor";
import { loader } from "@monaco-editor/react";
import EditorWorker from "monaco-editor/esm/vs/editor/editor.worker?worker";
import JsonWorker from "monaco-editor/esm/vs/language/json/json.worker?worker";
import CssWorker from "monaco-editor/esm/vs/language/css/css.worker?worker";
import HtmlWorker from "monaco-editor/esm/vs/language/html/html.worker?worker";
import TsWorker from "monaco-editor/esm/vs/language/typescript/ts.worker?worker";

interface MonacoEnvironmentShape {
  getWorker(workerId: string, label: string): Worker;
}

(globalThis as unknown as { MonacoEnvironment: MonacoEnvironmentShape }).MonacoEnvironment = {
  getWorker(_workerId: string, label: string): Worker {
    if (label === "json") return new JsonWorker();
    if (label === "css" || label === "scss" || label === "less") return new CssWorker();
    if (label === "html" || label === "handlebars" || label === "razor") {
      return new HtmlWorker();
    }
    if (label === "typescript" || label === "javascript") return new TsWorker();
    return new EditorWorker();
  },
};

loader.config({ monaco });

// Development-only debugging handle (also used by the native E2E harness to
// drive the same Monaco models the editor renders). Stripped from production.
if (import.meta.env.DEV) {
  (globalThis as unknown as { monaco?: typeof monaco }).monaco = monaco;
}

interface SimpleLanguageSpec {
  id: string;
  extensions: string[];
  aliases: string[];
  keywords: string[];
  builtins?: string[];
  lineComment?: RegExp;
  blockComment?: [RegExp, RegExp];
  extraRules?: Array<[RegExp, string | object]>;
}

function registerSimpleLanguage(spec: SimpleLanguageSpec): void {
  if (monaco.languages.getLanguages().some((lang) => lang.id === spec.id)) return;

  monaco.languages.register({
    id: spec.id,
    extensions: spec.extensions,
    aliases: spec.aliases,
  });

  const rootRules: Array<unknown[]> = [];
  if (spec.lineComment) rootRules.push([spec.lineComment, "comment"]);
  if (spec.blockComment) rootRules.push([spec.blockComment[0], "comment", "@blockComment"]);
  if (spec.extraRules) rootRules.push(...spec.extraRules);
  rootRules.push(
    [
      /[a-zA-Z_][\w']*/,
      {
        cases: {
          "@keywords": "keyword",
          "@builtins": "type",
          "@default": "identifier",
        },
      },
    ],
    [/0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|\d[\d_]*(\.\d[\d_]*)?([eE][+-]?\d+)?/, "number"],
    [/"([^"\\]|\\.)*$/, "string.invalid"],
    [/"/, "string", "@doubleString"],
    [/'/, "string", "@singleString"],
    [/[{}()[\]]/, "@brackets"],
    [/[;,.]/, "delimiter"],
    [/[=<>!+\-*/%&|^~?:]+/, "operator"]
  );

  const states: Record<string, unknown> = {
    root: rootRules,
    doubleString: [
      [/[^\\"]+/, "string"],
      [/\\./, "string.escape"],
      [/"/, "string", "@pop"],
    ],
    singleString: [
      [/[^\\']+/, "string"],
      [/\\./, "string.escape"],
      [/'/, "string", "@pop"],
    ],
  };

  if (spec.blockComment) {
    const closeFirst = spec.blockComment[1].source.charAt(0).replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
    states.blockComment = [
      [spec.blockComment[1], "comment", "@pop"],
      [new RegExp(`[^${closeFirst}]+`), "comment"],
      [/./, "comment"],
    ];
  }

  // Monarch requires the state map under `tokenizer`; `keywords` and
  // `builtins` live at the top level so `@keywords` / `@builtins` resolve.
  const languageDef = {
    defaultToken: "",
    tokenPostfix: `.${spec.id}`,
    keywords: spec.keywords,
    builtins: spec.builtins ?? [],
    tokenizer: states,
  };

  monaco.languages.setMonarchTokensProvider(
    spec.id,
    languageDef as unknown as monaco.languages.IMonarchLanguage
  );
}

// TOML is not in Monaco's basic-languages bundle, but Scrinium workspaces
// (including `anchor.policy.toml`) rely on it, so register a compact grammar.
if (!monaco.languages.getLanguages().some((lang) => lang.id === "toml")) {
  monaco.languages.register({
    id: "toml",
    extensions: [".toml"],
    aliases: ["TOML", "toml"],
  });
  monaco.languages.setMonarchTokensProvider("toml", {
    defaultToken: "",
    tokenPostfix: ".toml",
    tokenizer: {
      root: [
        [/#.*$/, "comment"],
        [/^\s*\[\[?[^\]]+\]\]?\s*$/, "type"],
        [/^\s*[A-Za-z0-9_.-]+(?=\s*=)/, "variable"],
        [/"""/, "string", "@mlBasicString"],
        [/'''/, "string", "@mlLiteralString"],
        [/"/, "string", "@basicString"],
        [/'/, "string", "@literalString"],
        [/\b(true|false)\b/, "keyword"],
        [
          /\b\d{4}-\d{1,2}-\d{1,2}([Tt ]\d{1,2}:\d{2}(:\d{2}(\.\d+)?)?([Zz]|[+-]\d{2}:\d{2})?)?\b/,
          "number",
        ],
        [
          /\b[+-]?(?:0x[0-9a-fA-F_]+|0o[0-7_]+|0b[01_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d[\d_]*)?)\b/,
          "number",
        ],
        [/[=,{}[\]]/, "delimiter"],
      ],
      basicString: [
        [/[^"\\]+/, "string"],
        [/\\./, "string.escape"],
        [/"/, "string", "@pop"],
      ],
      literalString: [
        [/[^']+/, "string"],
        [/'/, "string", "@pop"],
      ],
      mlBasicString: [
        [/"""/, "string", "@pop"],
        [/[^"]+/, "string"],
        [/"/, "string"],
      ],
      mlLiteralString: [
        [/'''/, "string", "@pop"],
        [/[^']+/, "string"],
        [/'/, "string"],
      ],
    },
  } as unknown as monaco.languages.IMonarchLanguage);
}

registerSimpleLanguage({
  id: "zig",
  extensions: [".zig"],
  aliases: ["Zig", "zig"],
  keywords: [
    "const", "var", "fn", "pub", "return", "if", "else", "while", "for", "switch",
    "break", "continue", "defer", "errdefer", "try", "catch", "struct", "enum",
    "union", "error", "test", "comptime", "inline", "extern", "export", "usingnamespace",
    "async", "await", "suspend", "resume", "orelse", "and", "or", "null", "undefined",
    "true", "false", "unreachable", "align", "linksection", "callconv", "noinline",
    "threadlocal", "volatile", "allowzero", "packed", "anytype", "anyframe",
  ],
  builtins: [
    "i8", "i16", "i32", "i64", "i128", "u8", "u16", "u32", "u64", "u128", "usize",
    "isize", "f16", "f32", "f64", "f80", "f128", "bool", "void", "noreturn", "type",
    "anyerror", "anyopaque", "anyframe", "comptime_int", "comptime_float",
  ],
  lineComment: /\/\/.*$/,
});

registerSimpleLanguage({
  id: "nim",
  extensions: [".nim", ".nims", ".nimble"],
  aliases: ["Nim", "nim"],
  keywords: [
    "proc", "func", "method", "iterator", "converter", "template", "macro", "type",
    "var", "let", "const", "if", "elif", "else", "when", "case", "of", "for", "while",
    "repeat", "until", "break", "continue", "return", "yield", "block", "try", "except",
    "finally", "raise", "defer", "import", "from", "export", "include", "as", "is",
    "isnot", "not", "and", "or", "xor", "shl", "shr", "in", "notin", "div", "mod",
    "nil", "true", "false", "discard", "static", "asm", "bind", "mixin", "concept",
    "distinct", "enum", "object", "ref", "ptr", "tuple", "set", "seq", "array",
    "openArray", "varargs", "untyped", "typed", "out", "sink", "lent", "borrow",
  ],
  builtins: ["int", "float", "string", "bool", "char", "byte", "uint", "cstring", "void"],
  lineComment: /#.*$/,
});

registerSimpleLanguage({
  id: "nix",
  extensions: [".nix"],
  aliases: ["Nix", "nix"],
  keywords: [
    "let", "in", "with", "inherit", "rec", "if", "then", "else", "assert", "or", "import",
    "builtins", "true", "false", "null", "throw", "abort",
  ],
  lineComment: /#.*$/,
  blockComment: [/\/\*/, /\*\//],
  extraRules: [
    [/\$\{/, "delimiter.bracket"],
    [/\b[0-9]+(\.[0-9]+)?\b/, "number"],
    [/<[a-zA-Z0-9._-]+>/, "string"],
  ],
});

registerSimpleLanguage({
  id: "haskell",
  extensions: [".hs", ".lhs"],
  aliases: ["Haskell", "haskell"],
  keywords: [
    "module", "where", "import", "qualified", "as", "hiding", "data", "type", "newtype",
    "class", "instance", "deriving", "do", "case", "of", "if", "then", "else", "let", "in",
    "infix", "infixl", "infixr", "default", "foreign", "forall", "family", "stock",
    "anyclass", "via", "pattern", "where", "rec", "proc",
  ],
  builtins: ["Int", "Integer", "Float", "Double", "Bool", "Char", "String", "Maybe", "Either", "IO"],
  lineComment: /--.*$/,
  blockComment: [/\{-/, /-\}/],
});

registerSimpleLanguage({
  id: "ocaml",
  extensions: [".ml", ".mli"],
  aliases: ["OCaml", "ocaml"],
  keywords: [
    "let", "rec", "and", "in", "fun", "function", "match", "with", "if", "then", "else",
    "for", "to", "downto", "while", "do", "done", "try", "exception", "raise", "type",
    "module", "struct", "sig", "end", "open", "include", "val", "external", "mutable",
    "private", "virtual", "method", "object", "class", "inherit", "initializer", "new",
    "as", "when", "of", "begin", "assert", "lazy", "true", "false", "or", "not",
  ],
  builtins: ["int", "float", "string", "bool", "char", "unit", "list", "array", "option", "result"],
  blockComment: [/\(\*/, /\*\)/],
});

registerSimpleLanguage({
  id: "erlang",
  extensions: [".erl", ".hrl"],
  aliases: ["Erlang", "erlang"],
  keywords: [
    "after", "begin", "case", "catch", "cond", "end", "fun", "if", "let", "of", "receive",
    "try", "when", "andalso", "orelse", "band", "bor", "bxor", "bnot", "bsl", "bsr",
    "div", "rem", "and", "or", "xor", "not", "maybe", "else",
  ],
  builtins: ["integer", "float", "atom", "list", "tuple", "map", "binary", "pid", "reference"],
  lineComment: /%.*$/,
});

registerSimpleLanguage({
  id: "elm",
  extensions: [".elm"],
  aliases: ["Elm", "elm"],
  keywords: [
    "module", "where", "import", "exposing", "as", "type", "alias", "port", "let", "in",
    "if", "then", "else", "case", "of", "infix", "infixl", "infixr", "effect", "command",
    "subscription",
  ],
  builtins: ["Int", "Float", "String", "Bool", "Char", "List", "Maybe", "Result", "Cmd", "Sub", "Html"],
  lineComment: /--.*$/,
  blockComment: [/\{-/, /-\}/],
});

registerSimpleLanguage({
  id: "groovy",
  extensions: [".groovy", ".gradle", ".gvy", ".gy", ".gsh"],
  aliases: ["Groovy", "groovy"],
  keywords: [
    "as", "assert", "break", "case", "catch", "class", "const", "continue", "def", "default",
    "do", "else", "enum", "extends", "final", "finally", "for", "if", "goto", "implements",
    "import", "in", "instanceof", "interface", "native", "new", "package", "private",
    "protected", "public", "return", "static", "strictfp", "super", "switch", "synchronized",
    "this", "throw", "throws", "trait", "transient", "try", "while", "true", "false", "null",
  ],
  builtins: ["int", "long", "short", "byte", "float", "double", "boolean", "char", "void", "String", "List", "Map"],
  lineComment: /\/\/.*$/,
  blockComment: [/\/\*/, /\*\//],
});

registerSimpleLanguage({
  id: "makefile",
  extensions: [".mak", ".mk", ".make"],
  aliases: ["Makefile", "makefile", "make"],
  keywords: [
    "include", "sinclude", "define", "endef", "ifdef", "ifndef", "ifeq", "ifneq", "else",
    "endif", "override", "export", "unexport", "private", "vpath", "undefine",
  ],
  lineComment: /#.*$/,
  extraRules: [
    [/^\t.*$/, "string"],
    [/^[A-Za-z0-9_.%/-]+(?=\s*[:+?]?=|\s*:(?!=))/, "type.identifier"],
    [/\$\([^)]*\)|\$\{[^}]*\}|\$[@<^?*]/, "variable"],
  ],
});

registerSimpleLanguage({
  id: "cmake",
  extensions: [".cmake"],
  aliases: ["CMake", "cmake"],
  keywords: [
    "if", "elseif", "else", "endif", "foreach", "endforeach", "while", "endwhile",
    "function", "endfunction", "macro", "endmacro", "return", "break", "continue",
    "set", "unset", "option", "message", "project", "cmake_minimum_required", "add_executable",
    "add_library", "target_link_libraries", "target_include_directories", "target_compile_features",
    "find_package", "include", "install", "configure_file", "file", "string", "list", "math",
  ],
  lineComment: /#.*$/,
  extraRules: [
    [/\$\{[^}]*\}/, "variable"],
    [/\b[A-Za-z_][A-Za-z0-9_]*(?=\s*\()/, "entity.name.function"],
  ],
});

registerSimpleLanguage({
  id: "fish",
  extensions: [".fish"],
  aliases: ["Fish", "fish"],
  keywords: [
    "if", "else", "end", "for", "in", "while", "switch", "case", "function", "return",
    "set", "begin", "and", "or", "not", "builtin", "command", "exec", "contains", "status",
    "test", "true", "false", "break", "continue",
  ],
  lineComment: /#.*$/,
  extraRules: [[/\$[A-Za-z_][A-Za-z0-9_]*/, "variable"]],
});

registerSimpleLanguage({
  id: "awk",
  extensions: [".awk"],
  aliases: ["AWK", "awk"],
  keywords: [
    "BEGIN", "END", "if", "else", "while", "for", "do", "break", "continue", "next",
    "exit", "return", "delete", "in", "function", "getline", "print", "printf",
  ],
  builtins: ["length", "substr", "index", "split", "sub", "gsub", "match", "sprintf", "tolower", "toupper"],
  lineComment: /#.*$/,
  extraRules: [[/\$[0-9]+/, "variable"]],
});

registerSimpleLanguage({
  id: "v",
  extensions: [".v"],
  aliases: ["V", "vlang"],
  keywords: [
    "module", "import", "fn", "pub", "mut", "const", "struct", "interface", "enum", "type",
    "union", "return", "if", "else", "for", "in", "match", "select", "go", "spawn", "defer",
    "unsafe", "or", "as", "is", "none", "true", "false", "break", "continue", "assert",
  ],
  builtins: ["int", "i8", "i16", "i32", "i64", "u8", "u16", "u32", "u64", "f32", "f64", "bool", "string", "void"],
  lineComment: /\/\/.*$/,
  blockComment: [/\/\*/, /\*\//],
});

registerSimpleLanguage({
  id: "odin",
  extensions: [".odin"],
  aliases: ["Odin", "odin"],
  keywords: [
    "package", "import", "foreign", "proc", "struct", "union", "enum", "bit_set", "bit_field",
    "map", "matrix", "dynamic", "const", "variable", "when", "if", "else", "for", "in", "switch",
    "case", "break", "continue", "fallthrough", "return", "defer", "using", "distinct", "cast",
    "transmute", "auto_cast", "or_else", "or_return", "true", "false", "nil", "context",
  ],
  builtins: ["int", "i8", "i16", "i32", "i64", "u8", "u16", "u32", "u64", "f32", "f64", "bool", "string", "cstring"],
  lineComment: /\/\/.*$/,
  blockComment: [/\/\*/, /\*\//],
});

registerSimpleLanguage({
  id: "gleam",
  extensions: [".gleam"],
  aliases: ["Gleam", "gleam"],
  keywords: [
    "pub", "fn", "let", "case", "if", "import", "as", "type", "opaque", "const", "todo",
    "panic", "use", "assert", "echo", "external", "true", "false",
  ],
  builtins: ["Int", "Float", "String", "Bool", "List", "Result", "Option", "BitArray", "Nil"],
  lineComment: /\/\/.*$/,
});

export { monaco };
