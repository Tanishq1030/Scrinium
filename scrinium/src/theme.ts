/* ------------------------------------------------------------------ */
/* Scrinium IDE themes                                                 */
/*                                                                     */
/* Four concepts ported from the design mockups: Legion Crimson,       */
/* Marble & Laurel, Tyrian Dusk, and Imperium. Every surface colour is */
/* exposed as an `--ide-*` custom property so components never need    */
/* hard-coded palette values. Monaco themes are derived from the same  */
/* tokens so editor syntax colours match the surrounding chrome.       */
/* ------------------------------------------------------------------ */

export type ThemeId =
  | "legion"
  | "marble"
  | "tyrian"
  | "imperium"
  | "cobalt"
  | "verdant"
  | "ember"
  | "abyssal";
export type ThemeAppearance = "dark" | "light";

export interface ThemePalette {
  /** Main editor / workbench background. */
  bg: string;
  /** Tab strip, panel header, rail surfaces. */
  bar: string;
  /** Sidebar, bottom panel body, palettes, menus. */
  side: string;
  /** Sidebar hover / pressed item. */
  sideHover: string;
  /** Active or selected sidebar item. */
  sideActive: string;
  border: string;
  borderStrong: string;
  text: string;
  /** Near-white (dark) / near-black (light) for active labels. */
  textStrong: string;
  /** Secondary copy, file rows, body text. */
  textSoft: string;
  /** Inactive tabs, rail labels, section headings. */
  muted: string;
  /** Disabled and placeholder text. */
  faint: string;
  accent: string;
  accentFg: string;
  accentSoft: string;
  inputBg: string;
  inputBorder: string;
  btnBg: string;
  btnBorder: string;
  btnText: string;
  badgeFg: string;
  badgeBorder: string;
  cardBg: string;
  cardBorder: string;
  cardText: string;
  statusBg: string;
  statusFg: string;
  statusBtnBg: string;
  shadow: string;
  shadowStrong: string;
  backdrop: string;
  hover: string;
  /** Semantic state colours for governance verdicts. */
  ok: string;
  okBg: string;
  okBorder: string;
  danger: string;
  dangerBg: string;
  dangerBorder: string;
  warn: string;
  warnBg: string;
  warnBorder: string;
  /** Syntax palette echoed from each concept. */
  syntax: {
    keyword: string;
    func: string;
    string: string;
    comment: string;
    line: string;
    warning: string;
  };
  /** Chrome colours for the embedded Monaco editor. */
  monaco: {
    lineHighlight: string;
    selection: string;
    guide: string;
    indentGuideActive: string;
    widgetBg: string;
    widgetBorder: string;
  };
}

export interface ThemeDefinition {
  id: ThemeId;
  name: string;
  subtitle: string;
  appearance: ThemeAppearance;
  palette: ThemePalette;
}

export const THEMES: ThemeDefinition[] = [
  {
    id: "legion",
    name: "Legion Crimson",
    subtitle: "Charcoal & crimson",
    appearance: "dark",
    palette: {
      bg: "#19191a",
      bar: "#111112",
      side: "#202021",
      sideHover: "#262628",
      sideActive: "#2c2c2e",
      border: "#2b2b2d",
      borderStrong: "#3b3b3e",
      text: "#dcdcdc",
      textStrong: "#ffffff",
      textSoft: "#bdbdbd",
      muted: "#8e8e8e",
      faint: "#777779",
      accent: "#d9534a",
      accentFg: "#19191a",
      accentSoft: "#3a2220",
      inputBg: "#202021",
      inputBorder: "#313133",
      btnBg: "#272729",
      btnBorder: "#3b3b3e",
      btnText: "#dcdcdc",
      badgeFg: "#e0b86a",
      badgeBorder: "#6b3a36",
      cardBg: "#202021",
      cardBorder: "#6b3a36",
      cardText: "#bdbdbd",
      statusBg: "#d9534a",
      statusFg: "#19191a",
      statusBtnBg: "rgba(255,255,255,0.18)",
      shadow: "0 8px 24px rgba(0,0,0,0.45)",
      shadowStrong: "0 12px 40px rgba(0,0,0,0.55)",
      backdrop: "rgba(0,0,0,0.6)",
      hover: "rgba(255,255,255,0.05)",
      ok: "#8fbf7f",
      okBg: "#1c2a1e",
      okBorder: "#3c5a3c",
      danger: "#f07a72",
      dangerBg: "#2e1a1a",
      dangerBorder: "#6b3a36",
      warn: "#e0b86a",
      warnBg: "#2b2418",
      warnBorder: "#6b3a36",
      syntax: {
        keyword: "#d9534a",
        func: "#f0f0f0",
        string: "#a3b98a",
        comment: "#8e8e8e",
        line: "#7a7a7a",
        warning: "#e0b86a",
      },
      monaco: {
        lineHighlight: "#ffffff0a",
        selection: "#d9534a55",
        guide: "#2b2b2d",
        indentGuideActive: "#3b3b3e",
        widgetBg: "#202021",
        widgetBorder: "#3b3b3e",
      },
    },
  },
  {
    id: "marble",
    name: "Marble & Laurel",
    subtitle: "Warm stone & laurel green",
    appearance: "light",
    palette: {
      bg: "#faf8f3",
      bar: "#efebe1",
      side: "#f1ede3",
      sideHover: "#eae5d8",
      sideActive: "#e4dfd1",
      border: "#d9d3c1",
      borderStrong: "#cfc8b4",
      text: "#2a2a28",
      textStrong: "#000000",
      textSoft: "#45423b",
      muted: "#6a665c",
      faint: "#8b867a",
      accent: "#3f6b3a",
      accentFg: "#faf8f3",
      accentSoft: "#e2ead9",
      inputBg: "#f1ede3",
      inputBorder: "#d6d0bf",
      btnBg: "#e9e4d6",
      btnBorder: "#cfc8b4",
      btnText: "#2a2a28",
      badgeFg: "#8a5a00",
      badgeBorder: "#b9a46a",
      cardBg: "#f3efe5",
      cardBorder: "#b9a46a",
      cardText: "#45423b",
      statusBg: "#3f6b3a",
      statusFg: "#faf8f3",
      statusBtnBg: "rgba(255,255,255,0.2)",
      shadow: "0 8px 24px rgba(60,50,20,0.18)",
      shadowStrong: "0 12px 40px rgba(60,50,20,0.24)",
      backdrop: "rgba(40,35,20,0.35)",
      hover: "rgba(42,42,40,0.05)",
      ok: "#2f6b34",
      okBg: "#e4efe0",
      okBorder: "#a9c4a0",
      danger: "#a83228",
      dangerBg: "#f6e3df",
      dangerBorder: "#c99a8f",
      warn: "#8a5a00",
      warnBg: "#f7edd6",
      warnBorder: "#b9a46a",
      syntax: {
        keyword: "#3f6b3a",
        func: "#3a3a30",
        string: "#4f7a24",
        comment: "#6f6b60",
        line: "#6f6b60",
        warning: "#8a5a00",
      },
      monaco: {
        lineHighlight: "#00000008",
        selection: "#3f6b3a33",
        guide: "#d9d3c1",
        indentGuideActive: "#b9b29f",
        widgetBg: "#f3efe5",
        widgetBorder: "#cfc8b4",
      },
    },
  },
  {
    id: "tyrian",
    name: "Tyrian Dusk",
    subtitle: "Aubergine & orchid",
    appearance: "dark",
    palette: {
      bg: "#1b1720",
      bar: "#14111a",
      side: "#221d29",
      sideHover: "#27212f",
      sideActive: "#2e2736",
      border: "#2d2735",
      borderStrong: "#3e3548",
      text: "#ddd6e3",
      textStrong: "#ffffff",
      textSoft: "#c4bccc",
      muted: "#948c9e",
      faint: "#80788a",
      accent: "#b98ad1",
      accentFg: "#1b1720",
      accentSoft: "#33283d",
      inputBg: "#221d29",
      inputBorder: "#332c3d",
      btnBg: "#2a2430",
      btnBorder: "#3e3548",
      btnText: "#ddd6e3",
      badgeFg: "#e8c27a",
      badgeBorder: "#5a4670",
      cardBg: "#241f2b",
      cardBorder: "#5a4670",
      cardText: "#c4bccc",
      statusBg: "#b98ad1",
      statusFg: "#1b1720",
      statusBtnBg: "rgba(255,255,255,0.18)",
      shadow: "0 8px 24px rgba(0,0,0,0.45)",
      shadowStrong: "0 12px 40px rgba(0,0,0,0.55)",
      backdrop: "rgba(0,0,0,0.6)",
      hover: "rgba(255,255,255,0.05)",
      ok: "#8fbf9f",
      okBg: "#1f2a25",
      okBorder: "#3d5a4a",
      danger: "#e07a86",
      dangerBg: "#2e1c24",
      dangerBorder: "#6b3a4d",
      warn: "#e8c27a",
      warnBg: "#2c261f",
      warnBorder: "#5a4670",
      syntax: {
        keyword: "#b98ad1",
        func: "#eadff5",
        string: "#a3b98a",
        comment: "#948c9e",
        line: "#80788a",
        warning: "#e8c27a",
      },
      monaco: {
        lineHighlight: "#ffffff0a",
        selection: "#b98ad155",
        guide: "#2d2735",
        indentGuideActive: "#3e3548",
        widgetBg: "#241f2b",
        widgetBorder: "#3e3548",
      },
    },
  },
  {
    id: "imperium",
    name: "Imperium",
    subtitle: "Obsidian & antique gold",
    appearance: "dark",
    palette: {
      bg: "#1c1c1e",
      bar: "#17171a",
      side: "#232326",
      sideHover: "#28282c",
      sideActive: "#2f2f34",
      border: "#2e2e32",
      borderStrong: "#3a3a40",
      text: "#d4d0c8",
      textStrong: "#ffffff",
      textSoft: "#bdb9b0",
      muted: "#8f8b83",
      faint: "#77736b",
      accent: "#c9a66b",
      accentFg: "#1c1c1e",
      accentSoft: "#332e22",
      inputBg: "#232326",
      inputBorder: "#333338",
      btnBg: "#2a2a2e",
      btnBorder: "#3a3a40",
      btnText: "#d4d0c8",
      badgeFg: "#e0b86a",
      badgeBorder: "#6b5a38",
      cardBg: "#222226",
      cardBorder: "#6b5a38",
      cardText: "#bdb9b0",
      statusBg: "#c9a66b",
      statusFg: "#1c1c1e",
      statusBtnBg: "rgba(255,255,255,0.18)",
      shadow: "0 8px 24px rgba(0,0,0,0.45)",
      shadowStrong: "0 12px 40px rgba(0,0,0,0.55)",
      backdrop: "rgba(0,0,0,0.6)",
      hover: "rgba(255,255,255,0.05)",
      ok: "#9fbf8a",
      okBg: "#232a1f",
      okBorder: "#4a5a3a",
      danger: "#e08070",
      dangerBg: "#2e1e1c",
      dangerBorder: "#6b4a3a",
      warn: "#e0b86a",
      warnBg: "#2a2418",
      warnBorder: "#6b5a38",
      syntax: {
        keyword: "#c9a66b",
        func: "#e6dcc4",
        string: "#a3b98a",
        comment: "#8a867d",
        line: "#77736b",
        warning: "#e0b86a",
      },
      monaco: {
        lineHighlight: "#ffffff0a",
        selection: "#c9a66b55",
        guide: "#2e2e32",
        indentGuideActive: "#3a3a40",
        widgetBg: "#232326",
        widgetBorder: "#3a3a40",
      },
    },
  },
  {
    id: "cobalt",
    name: "Cobalt Chancery",
    subtitle: "Deep navy & ice blue",
    appearance: "dark",
    palette: {
      bg: "#101722",
      bar: "#0b111a",
      side: "#16202e",
      sideHover: "#1b2635",
      sideActive: "#202c3d",
      border: "#24303f",
      borderStrong: "#33425a",
      text: "#d7dee8",
      textStrong: "#ffffff",
      textSoft: "#b4c0d0",
      muted: "#8794a6",
      faint: "#6f7c8e",
      accent: "#6ea8fe",
      accentFg: "#0b111a",
      accentSoft: "#1b2c44",
      inputBg: "#16202e",
      inputBorder: "#2b3a4e",
      btnBg: "#1c2735",
      btnBorder: "#33425a",
      btnText: "#d7dee8",
      badgeFg: "#e8c27a",
      badgeBorder: "#5a4a2f",
      cardBg: "#16202e",
      cardBorder: "#33425a",
      cardText: "#b4c0d0",
      statusBg: "#6ea8fe",
      statusFg: "#0b111a",
      statusBtnBg: "rgba(255,255,255,0.22)",
      shadow: "0 8px 24px rgba(0,0,0,0.5)",
      shadowStrong: "0 12px 40px rgba(0,0,0,0.6)",
      backdrop: "rgba(0,0,0,0.62)",
      hover: "rgba(255,255,255,0.05)",
      ok: "#7fc8a0",
      okBg: "#132a24",
      okBorder: "#2f5748",
      danger: "#f08a8a",
      dangerBg: "#2e1b20",
      dangerBorder: "#6b3a44",
      warn: "#e8c27a",
      warnBg: "#2b2519",
      warnBorder: "#5a4a2f",
      syntax: {
        keyword: "#6ea8fe",
        func: "#e3ecf7",
        string: "#9fc59a",
        comment: "#8794a6",
        line: "#6f7c8e",
        warning: "#e8c27a",
      },
      monaco: {
        lineHighlight: "#ffffff0a",
        selection: "#6ea8fe55",
        guide: "#24303f",
        indentGuideActive: "#33425a",
        widgetBg: "#16202e",
        widgetBorder: "#33425a",
      },
    },
  },
  {
    id: "verdant",
    name: "Verdant Vellum",
    subtitle: "Parchment & forest ink",
    appearance: "light",
    palette: {
      bg: "#f7f4e9",
      bar: "#ece6d5",
      side: "#f0ebdc",
      sideHover: "#e8e2d0",
      sideActive: "#e0d9c5",
      border: "#d8d0ba",
      borderStrong: "#c9c0a8",
      text: "#2b2c24",
      textStrong: "#000000",
      textSoft: "#4a4a3d",
      muted: "#6d6c5b",
      faint: "#8c8a76",
      accent: "#4f6b3a",
      accentFg: "#f7f4e9",
      accentSoft: "#e3e9d5",
      inputBg: "#f0ebdc",
      inputBorder: "#d3cab2",
      btnBg: "#e7e1cf",
      btnBorder: "#c9c0a8",
      btnText: "#2b2c24",
      badgeFg: "#7a5a12",
      badgeBorder: "#b9a46a",
      cardBg: "#f2edde",
      cardBorder: "#b9a46a",
      cardText: "#4a4a3d",
      statusBg: "#4f6b3a",
      statusFg: "#f7f4e9",
      statusBtnBg: "rgba(255,255,255,0.2)",
      shadow: "0 8px 24px rgba(60,50,20,0.18)",
      shadowStrong: "0 12px 40px rgba(60,50,20,0.24)",
      backdrop: "rgba(40,35,20,0.35)",
      hover: "rgba(43,44,36,0.05)",
      ok: "#3a6b3f",
      okBg: "#e3efdf",
      okBorder: "#a9c4a0",
      danger: "#a03a2e",
      dangerBg: "#f5e2dc",
      dangerBorder: "#c99a8f",
      warn: "#7a5a12",
      warnBg: "#f5ecd2",
      warnBorder: "#b9a46a",
      syntax: {
        keyword: "#4f6b3a",
        func: "#3c3d30",
        string: "#5a7a2a",
        comment: "#6d6c5b",
        line: "#6d6c5b",
        warning: "#7a5a12",
      },
      monaco: {
        lineHighlight: "#00000008",
        selection: "#4f6b3a33",
        guide: "#d8d0ba",
        indentGuideActive: "#b9b29f",
        widgetBg: "#f2edde",
        widgetBorder: "#c9c0a8",
      },
    },
  },
  {
    id: "ember",
    name: "Ember Forge",
    subtitle: "Charcoal & copper",
    appearance: "dark",
    palette: {
      bg: "#1a1614",
      bar: "#120f0d",
      side: "#211c18",
      sideHover: "#27211c",
      sideActive: "#2e2721",
      border: "#302821",
      borderStrong: "#443a30",
      text: "#e0d6cc",
      textStrong: "#ffffff",
      textSoft: "#c4b8ab",
      muted: "#9a8c7e",
      faint: "#7f7265",
      accent: "#d98b4a",
      accentFg: "#1a1614",
      accentSoft: "#3a2a1c",
      inputBg: "#211c18",
      inputBorder: "#3a3027",
      btnBg: "#2a231d",
      btnBorder: "#443a30",
      btnText: "#e0d6cc",
      badgeFg: "#e8c27a",
      badgeBorder: "#6b4a2f",
      cardBg: "#211c18",
      cardBorder: "#6b4a2f",
      cardText: "#c4b8ab",
      statusBg: "#d98b4a",
      statusFg: "#1a1614",
      statusBtnBg: "rgba(255,255,255,0.18)",
      shadow: "0 8px 24px rgba(0,0,0,0.45)",
      shadowStrong: "0 12px 40px rgba(0,0,0,0.55)",
      backdrop: "rgba(0,0,0,0.6)",
      hover: "rgba(255,255,255,0.05)",
      ok: "#9fbf8a",
      okBg: "#232a1f",
      okBorder: "#4a5a3a",
      danger: "#e08070",
      dangerBg: "#2e1c18",
      dangerBorder: "#6b4034",
      warn: "#e8c27a",
      warnBg: "#2b2418",
      warnBorder: "#6b4a2f",
      syntax: {
        keyword: "#d98b4a",
        func: "#f0e6da",
        string: "#a3b98a",
        comment: "#9a8c7e",
        line: "#7f7265",
        warning: "#e8c27a",
      },
      monaco: {
        lineHighlight: "#ffffff0a",
        selection: "#d98b4a55",
        guide: "#302821",
        indentGuideActive: "#443a30",
        widgetBg: "#211c18",
        widgetBorder: "#443a30",
      },
    },
  },
  {
    id: "abyssal",
    name: "Abyssal Tide",
    subtitle: "Deep teal & seafoam",
    appearance: "dark",
    palette: {
      bg: "#0f1a1b",
      bar: "#0a1213",
      side: "#142224",
      sideHover: "#182a2c",
      sideActive: "#1d3133",
      border: "#223537",
      borderStrong: "#2f4a4c",
      text: "#cfe0de",
      textStrong: "#ffffff",
      textSoft: "#aec7c4",
      muted: "#7f9c99",
      faint: "#6a8683",
      accent: "#4fc7b8",
      accentFg: "#0a1213",
      accentSoft: "#173634",
      inputBg: "#142224",
      inputBorder: "#274041",
      btnBg: "#1a2b2d",
      btnBorder: "#2f4a4c",
      btnText: "#cfe0de",
      badgeFg: "#e0c07a",
      badgeBorder: "#5a4a2f",
      cardBg: "#142224",
      cardBorder: "#2f4a4c",
      cardText: "#aec7c4",
      statusBg: "#4fc7b8",
      statusFg: "#0a1213",
      statusBtnBg: "rgba(255,255,255,0.2)",
      shadow: "0 8px 24px rgba(0,0,0,0.45)",
      shadowStrong: "0 12px 40px rgba(0,0,0,0.55)",
      backdrop: "rgba(0,0,0,0.6)",
      hover: "rgba(255,255,255,0.05)",
      ok: "#8fd0a0",
      okBg: "#173027",
      okBorder: "#35604a",
      danger: "#e08a8a",
      dangerBg: "#2e1d1f",
      dangerBorder: "#6b3a44",
      warn: "#e0c07a",
      warnBg: "#2a2519",
      warnBorder: "#5a4a2f",
      syntax: {
        keyword: "#4fc7b8",
        func: "#e2f1ef",
        string: "#a3b98a",
        comment: "#7f9c99",
        line: "#6a8683",
        warning: "#e0c07a",
      },
      monaco: {
        lineHighlight: "#ffffff0a",
        selection: "#4fc7b855",
        guide: "#223537",
        indentGuideActive: "#2f4a4c",
        widgetBg: "#142224",
        widgetBorder: "#2f4a4c",
      },
    },
  },
];

export const DEFAULT_THEME_ID: ThemeId = "legion";
const STORAGE_KEY = "scrinium.theme";

export function isThemeId(value: unknown): value is ThemeId {
  return typeof value === "string" && THEMES.some((t) => t.id === value);
}

export function getTheme(id: ThemeId): ThemeDefinition {
  return THEMES.find((t) => t.id === id) ?? THEMES[0];
}

export function getStoredThemeId(): ThemeId {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    return isThemeId(stored) ? stored : DEFAULT_THEME_ID;
  } catch {
    return DEFAULT_THEME_ID;
  }
}

export function saveThemeId(id: ThemeId): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, id);
  } catch {
    /* storage may be unavailable in hardened webviews */
  }
}

export function monacoThemeName(id: ThemeId): string {
  return `scrinium-${id}`;
}

/** Map every palette token into its `--ide-*` custom property. */
export function buildThemeCssVars(theme: ThemeDefinition): Record<string, string> {
  const p = theme.palette;
  const vars: Record<string, string> = {
    "--ide-bg": p.bg,
    "--ide-bar": p.bar,
    "--ide-rail": p.bar,
    "--ide-side": p.side,
    "--ide-side-hover": p.sideHover,
    "--ide-side-active": p.sideActive,
    "--ide-active": p.sideActive,
    "--ide-border": p.border,
    "--ide-border-strong": p.borderStrong,
    "--ide-text": p.text,
    "--ide-text-strong": p.textStrong,
    "--ide-text-soft": p.textSoft,
    "--ide-muted": p.muted,
    "--ide-faint": p.faint,
    "--ide-accent": p.accent,
    "--ide-accent-fg": p.accentFg,
    "--ide-accent-soft": p.accentSoft,
    "--ide-input-bg": p.inputBg,
    "--ide-input-border": p.inputBorder,
    "--ide-btn-bg": p.btnBg,
    "--ide-btn-border": p.btnBorder,
    "--ide-btn-text": p.btnText,
    "--ide-badge-fg": p.badgeFg,
    "--ide-badge-border": p.badgeBorder,
    "--ide-card-bg": p.cardBg,
    "--ide-card-border": p.cardBorder,
    "--ide-card-text": p.cardText,
    "--ide-status-bg": p.statusBg,
    "--ide-status-fg": p.statusFg,
    "--ide-status-btn-bg": p.statusBtnBg,
    "--ide-shadow": p.shadow,
    "--ide-shadow-strong": p.shadowStrong,
    "--ide-backdrop": p.backdrop,
    "--ide-hover": p.hover,
    "--ide-ok": p.ok,
    "--ide-ok-bg": p.okBg,
    "--ide-ok-border": p.okBorder,
    "--ide-danger": p.danger,
    "--ide-danger-bg": p.dangerBg,
    "--ide-danger-border": p.dangerBorder,
    "--ide-warn": p.warn,
    "--ide-warn-bg": p.warnBg,
    "--ide-warn-border": p.warnBorder,
    "--ide-syn-keyword": p.syntax.keyword,
    "--ide-syn-func": p.syntax.func,
    "--ide-syn-string": p.syntax.string,
    "--ide-syn-comment": p.syntax.comment,
    "--ide-syn-line": p.syntax.line,
    "--ide-syn-warning": p.syntax.warning,
  };
  return vars;
}

/** Apply a theme to the document root, including native form chrome. */
export function applyThemeToDocument(theme: ThemeDefinition): void {
  const root = document.documentElement;
  root.dataset.theme = theme.id;
  root.style.colorScheme = theme.appearance;
  for (const [name, value] of Object.entries(buildThemeCssVars(theme))) {
    root.style.setProperty(name, value);
  }
}

/* ------------------------------------------------------------------ */
/* Monaco                                                              */
/* ------------------------------------------------------------------ */

interface MonacoLike {
  editor: {
    defineTheme(
      name: string,
      theme: {
        base: "vs" | "vs-dark" | "hc-black" | "hc-light";
        inherit: boolean;
        rules: Array<{ token: string; foreground?: string; fontStyle?: string }>;
        colors: Record<string, string>;
      }
    ): void;
  };
}

function hex(color: string): string {
  return color.replace("#", "");
}

/** Register one Monaco theme per Scrinium palette. */
export function defineScriniumMonacoThemes(monaco: MonacoLike): void {
  for (const theme of THEMES) {
    const p = theme.palette;
    const s = p.syntax;
    monaco.editor.defineTheme(monacoThemeName(theme.id), {
      base: theme.appearance === "dark" ? "vs-dark" : "vs",
      inherit: true,
      rules: [
        { token: "", foreground: hex(p.text) },
        { token: "keyword", foreground: hex(s.keyword) },
        { token: "keyword.control", foreground: hex(s.keyword) },
        { token: "keyword.operator", foreground: hex(p.muted) },
        { token: "string", foreground: hex(s.string) },
        { token: "string.escape", foreground: hex(s.warning) },
        { token: "number", foreground: hex(s.warning) },
        { token: "comment", foreground: hex(s.comment) },
        { token: "comment.doc", foreground: hex(s.comment), fontStyle: "italic" },
        { token: "type", foreground: hex(s.func) },
        { token: "type.identifier", foreground: hex(s.func) },
        { token: "entity.name.type", foreground: hex(s.func) },
        { token: "entity.name.function", foreground: hex(s.func) },
        { token: "function", foreground: hex(s.func) },
        { token: "identifier", foreground: hex(p.text) },
        { token: "variable", foreground: hex(p.text) },
        { token: "delimiter", foreground: hex(p.textSoft) },
        { token: "operator", foreground: hex(p.textSoft) },
        { token: "tag", foreground: hex(s.keyword) },
        { token: "attribute.name", foreground: hex(s.keyword) },
        { token: "attribute.value", foreground: hex(s.string) },
        { token: "key", foreground: hex(s.keyword) },
        { token: "metatag", foreground: hex(s.keyword) },
      ],
      colors: {
        "editor.background": p.bg,
        "editor.foreground": p.text,
        "editorLineNumber.foreground": s.line,
        "editorLineNumber.activeForeground": p.text,
        "editorCursor.foreground": p.accent,
        "editor.selectionBackground": p.monaco.selection,
        "editor.inactiveSelectionBackground": p.monaco.selection,
        "editor.lineHighlightBackground": p.monaco.lineHighlight,
        "editor.lineHighlightBorder": "#00000000",
        "editorIndentGuide.background1": p.monaco.guide,
        "editorIndentGuide.activeBackground1": p.monaco.indentGuideActive,
        "editorWhitespace.foreground": p.monaco.guide,
        "editorWidget.background": p.monaco.widgetBg,
        "editorWidget.border": p.monaco.widgetBorder,
        "editorSuggestWidget.background": p.monaco.widgetBg,
        "editorSuggestWidget.border": p.monaco.widgetBorder,
        "editorSuggestWidget.selectedBackground": p.sideActive,
        "editorHoverWidget.background": p.monaco.widgetBg,
        "editorHoverWidget.border": p.monaco.widgetBorder,
        "editorOverviewRuler.border": p.border,
        "minimap.background": p.bg,
        "scrollbarSlider.background": `${p.accent}22`,
        "scrollbarSlider.hoverBackground": `${p.accent}33`,
        "scrollbarSlider.activeBackground": `${p.accent}44`,
      },
    });
  }
}
