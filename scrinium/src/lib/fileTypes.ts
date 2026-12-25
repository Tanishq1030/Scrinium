/* ------------------------------------------------------------------ */
/* File type detection                                                 */
/*                                                                     */
/* Opening any workspace file should do something sensible: source      */
/* files get a Monaco language, media files get a native preview, and   */
/* unknown binary files fall back to an information view.              */
/* ------------------------------------------------------------------ */

export type FileViewKind = "text" | "image" | "video" | "audio" | "pdf" | "binary";

export interface FileTypeInfo {
  kind: FileViewKind;
  /** Monaco language id for text files (or a display id for media). */
  language: string;
  mime: string;
  label: string;
  /** SVG stays editable text but can be rendered in the preview pane. */
  isSvg: boolean;
}

const LANGUAGE_BY_EXT: Record<string, string> = {
  // Systems / compiled
  rs: "rust",
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  cplusplus: "cpp",
  hpp: "cpp",
  hh: "cpp",
  hxx: "cpp",
  ino: "cpp",
  cs: "csharp",
  csx: "csharp",
  cake: "csharp",
  go: "go",
  java: "java",
  jav: "java",
  kt: "kotlin",
  kts: "kotlin",
  scala: "scala",
  sc: "scala",
  sbt: "scala",
  swift: "swift",
  m: "objective-c",
  mm: "objective-c",
  pas: "pascal",
  p: "pascal",
  d: "cpp",
  zig: "zig",
  nim: "nim",
  v: "systemverilog",
  sv: "systemverilog",
  svh: "systemverilog",
  vh: "systemverilog",
  mips: "mips",
  s: "mips",

  // Web / scripting
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  es6: "javascript",
  py: "python",
  pyw: "python",
  pyi: "python",
  rpy: "python",
  rb: "ruby",
  rbx: "ruby",
  rake: "ruby",
  gemspec: "ruby",
  php: "php",
  phtml: "php",
  php4: "php",
  php5: "php",
  pl: "perl",
  pm: "perl",
  lua: "lua",
  luau: "lua",
  r: "r",
  jl: "julia",
  dart: "dart",
  ex: "elixir",
  exs: "elixir",
  erl: "erlang",
  hrl: "erlang",
  clj: "clojure",
  cljs: "clojure",
  cljc: "clojure",
  edn: "clojure",
  coffee: "coffeescript",
  fs: "fsharp",
  fsi: "fsharp",
  fsx: "fsharp",
  fsscript: "fsharp",
  ml: "ocaml",
  mli: "ocaml",
  hs: "haskell",
  lhs: "haskell",
  elm: "elm",
  groovy: "groovy",
  gradle: "groovy",
  vv: "v",
  odin: "odin",
  gleam: "gleam",
  nix: "nix",
  scm: "scheme",
  ss: "scheme",
  rkt: "scheme",
  tcl: "tcl",
  vb: "vb",
  vbs: "vb",
  sol: "sol",
  proto: "proto",
  graphql: "graphql",
  gql: "graphql",
  bicep: "bicep",
  tf: "hcl",
  tfvars: "hcl",
  hcl: "hcl",
  cyp: "cypher",
  cypher: "cypher",
  rq: "sparql",
  sparql: "sparql",
  wgsl: "wgsl",
  qs: "qsharp",
  tsp: "typespec",
  abap: "abap",
  cls: "apex",
  azcli: "azcli",
  mligo: "cameligo",
  ligo: "pascaligo",
  flow: "flow9",
  lex: "lexon",
  m3: "m3",
  i3: "m3",
  mg: "m3",
  ig: "m3",
  dax: "msdax",
  msdax: "msdax",
  pq: "powerquery",
  pqm: "powerquery",
  pla: "pla",
  dats: "postiats",
  sats: "postiats",
  hats: "postiats",
  st: "st",
  iecst: "st",
  iecplc: "st",
  sb: "sb",
  aes: "sophia",
  rlib: "rust",

  // Shells
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  ksh: "shell",
  fish: "fish",
  ps1: "powershell",
  psm1: "powershell",
  psd1: "powershell",
  bat: "bat",
  cmd: "bat",
  awk: "awk",
  makefile: "makefile",
  mk: "makefile",
  cmake: "cmake",

  // Config / data / markup
  toml: "toml",
  json: "json",
  jsonc: "json",
  json5: "json",
  jsonl: "json",
  ipynb: "json",
  yaml: "yaml",
  yml: "yaml",
  ini: "ini",
  cfg: "ini",
  conf: "ini",
  properties: "ini",
  env: "ini",
  xml: "xml",
  xsd: "xml",
  xsl: "xml",
  xslt: "xml",
  dtd: "xml",
  plist: "xml",
  csproj: "xml",
  fsproj: "xml",
  vbproj: "xml",
  props: "xml",
  targets: "xml",
  xaml: "xml",
  svg: "xml",
  md: "markdown",
  markdown: "markdown",
  mdx: "mdx",
  mdown: "markdown",
  mkd: "markdown",
  mkdn: "markdown",
  rst: "restructuredtext",
  html: "html",
  htm: "html",
  xhtml: "html",
  shtml: "html",
  vue: "html",
  svelte: "html",
  astro: "html",
  hbs: "handlebars",
  handlebars: "handlebars",
  mustache: "handlebars",
  cshtml: "razor",
  razor: "razor",
  pug: "pug",
  jade: "pug",
  twig: "twig",
  liquid: "liquid",
  ftl: "freemarker2",
  ftlh: "freemarker2",
  ftlx: "freemarker2",
  css: "css",
  scss: "scss",
  less: "less",
  sql: "sql",
  mysql: "mysql",
  pgsql: "pgsql",
  redis: "redis",
  dockerfile: "dockerfile",
  txt: "plaintext",
  text: "plaintext",
  log: "plaintext",
  csv: "plaintext",
  tsv: "plaintext",
};

const LANGUAGE_BY_FILENAME: Record<string, string> = {
  dockerfile: "dockerfile",
  containerfile: "dockerfile",
  makefile: "makefile",
  gnumakefile: "makefile",
  "cmakelists.txt": "cmake",
  "cargo.toml": "toml",
  "cargo.lock": "toml",
  "anchor.policy.toml": "toml",
  "package.json": "json",
  "package-lock.json": "json",
  "tsconfig.json": "json",
  "jsconfig.json": "json",
  "composer.json": "json",
  "pyproject.toml": "toml",
  "rust-toolchain.toml": "toml",
  ".gitignore": "plaintext",
  ".dockerignore": "plaintext",
  ".editorconfig": "ini",
  ".gitconfig": "ini",
  ".gitattributes": "plaintext",
  ".bashrc": "shell",
  ".bash_profile": "shell",
  ".zshrc": "shell",
  ".profile": "shell",
  ".env": "ini",
  "justfile": "makefile",
};

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  apng: "image/apng",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  jfif: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  ico: "image/x-icon",
  cur: "image/x-icon",
  avif: "image/avif",
};

const VIDEO_MIME_BY_EXT: Record<string, string> = {
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  ogv: "video/ogg",
  mov: "video/quicktime",
  mkv: "video/x-matroska",
};

const AUDIO_MIME_BY_EXT: Record<string, string> = {
  mp3: "audio/mpeg",
  wav: "audio/wav",
  wave: "audio/wav",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  flac: "audio/flac",
  opus: "audio/ogg; codecs=opus",
  weba: "audio/webm",
};

const BINARY_EXTENSIONS = new Set([
  "zip", "rar", "7z", "tar", "gz", "tgz", "bz2", "xz", "zst",
  "exe", "dll", "so", "dylib", "bin", "o", "obj", "a", "lib",
  "wasm", "class", "jar", "war", "apk", "ipa", "dmg", "iso", "img",
  "pdb", "pyc", "pyo", "pyd", "node", "rlib", "rmeta",
  "woff", "woff2", "ttf", "otf", "eot",
  "psd", "ai", "eps", "sketch", "fig",
  "doc", "docx", "xls", "xlsx", "ppt", "pptx", "odt", "ods", "odp",
  "sqlite", "sqlite3", "db", "parquet", "avro", "pak", "asar",
  "tif", "tiff", "heic", "heif", "raw", "cr2", "nef",
]);

function splitPath(filePath: string): { base: string; ext: string } {
  const normalized = filePath.replace(/\\/g, "/");
  const base = normalized.split("/").pop() ?? normalized;
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 || (dot === 0 && base.length > 1) ? base.slice(dot + 1).toLowerCase() : "";
  return { base: base.toLowerCase(), ext };
}

export function inferLanguage(filePath: string): string {
  const { base, ext } = splitPath(filePath);
  return LANGUAGE_BY_FILENAME[base] ?? LANGUAGE_BY_EXT[ext] ?? "plaintext";
}

export function isSvgPath(filePath: string): boolean {
  return splitPath(filePath).ext === "svg";
}

export function getFileType(filePath: string): FileTypeInfo {
  const { base, ext } = splitPath(filePath);

  if (isSvgPath(filePath)) {
    return {
      kind: "text",
      language: "xml",
      mime: "image/svg+xml",
      label: "SVG image",
      isSvg: true,
    };
  }

  const imageMime = IMAGE_MIME_BY_EXT[ext];
  if (imageMime) {
    return {
      kind: "image",
      language: "image",
      mime: imageMime,
      label: `${ext.toUpperCase()} image`,
      isSvg: false,
    };
  }

  const videoMime = VIDEO_MIME_BY_EXT[ext];
  if (videoMime) {
    return {
      kind: "video",
      language: "video",
      mime: videoMime,
      label: `${ext.toUpperCase()} video`,
      isSvg: false,
    };
  }

  const audioMime = AUDIO_MIME_BY_EXT[ext];
  if (audioMime) {
    return {
      kind: "audio",
      language: "audio",
      mime: audioMime,
      label: `${ext.toUpperCase()} audio`,
      isSvg: false,
    };
  }

  if (ext === "pdf") {
    return {
      kind: "pdf",
      language: "pdf",
      mime: "application/pdf",
      label: "PDF document",
      isSvg: false,
    };
  }

  if (BINARY_EXTENSIONS.has(ext) || base === ".ds_store") {
    return {
      kind: "binary",
      language: "binary",
      mime: "application/octet-stream",
      label: ext ? `${ext.toUpperCase()} binary` : "Binary file",
      isSvg: false,
    };
  }

  return {
    kind: "text",
    language: inferLanguage(filePath),
    mime: "text/plain",
    label: LANGUAGE_BY_FILENAME[base] ?? LANGUAGE_BY_EXT[ext] ?? "plaintext",
    isSvg: false,
  };
}

/** Tab / status display label for a path, e.g. "TypeScript" or "PNG image". */
export function fileTypeLabel(filePath: string): string {
  const info = getFileType(filePath);
  if (info.kind !== "text") return info.label;
  if (info.isSvg) return "SVG (XML)";
  return info.language;
}
