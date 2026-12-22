// OpenCode-compatible TUI colour themes.
// Palettes follow the official OpenCode TUI themes (default "opencode" v2,
// "opencode-classic" and the common built-ins).

export const THEMES = {
  opencode: {
    label: "OpenCode",
    background: "#080808",
    panel: "#141414",
    raised: "#1e1e1e",
    text: "#eeeeee",
    bright: "#ffffff",
    muted: "#808080",
    primary: "#fab283",
    accent: "#9d7cd8",
    success: "#7fd88f",
    error: "#e06c75",
    warning: "#f5a742",
    info: "#56b6c2",
    border: "#484848",
    selection: "#426097"
  },
  "opencode-classic": {
    label: "OpenCode Classic",
    background: "#0a0a0a",
    panel: "#141414",
    raised: "#1e1e1e",
    text: "#eeeeee",
    bright: "#ffffff",
    muted: "#808080",
    primary: "#fab283",
    accent: "#9d7cd8",
    success: "#7fd88f",
    error: "#e06c75",
    warning: "#f5a742",
    info: "#5c9cf5",
    border: "#484848",
    selection: "#323232"
  },
  catppuccin: {
    label: "Catppuccin Mocha",
    background: "#1e1e2e",
    panel: "#181825",
    raised: "#313244",
    text: "#cdd6f4",
    bright: "#ffffff",
    muted: "#6c7086",
    primary: "#cba6f7",
    accent: "#f5c2e7",
    success: "#a6e3a1",
    error: "#f38ba8",
    warning: "#fab387",
    info: "#89b4fa",
    border: "#45475a",
    selection: "#585b70"
  },
  dracula: {
    label: "Dracula",
    background: "#282a36",
    panel: "#21222c",
    raised: "#343746",
    text: "#f8f8f2",
    bright: "#ffffff",
    muted: "#6272a4",
    primary: "#bd93f9",
    accent: "#ff79c6",
    success: "#50fa7b",
    error: "#ff5555",
    warning: "#f1fa8c",
    info: "#8be9fd",
    border: "#44475a",
    selection: "#44475a"
  },
  gruvbox: {
    label: "Gruvbox",
    background: "#282828",
    panel: "#1d2021",
    raised: "#3c3836",
    text: "#ebdbb2",
    bright: "#fbf1c7",
    muted: "#928374",
    primary: "#fabd2f",
    accent: "#fe8019",
    success: "#b8bb26",
    error: "#fb4934",
    warning: "#fabd2f",
    info: "#83a598",
    border: "#504945",
    selection: "#504945"
  },
  nord: {
    label: "Nord",
    background: "#2e3440",
    panel: "#3b4252",
    raised: "#434c5e",
    text: "#eceff4",
    bright: "#ffffff",
    muted: "#616e88",
    primary: "#88c0d0",
    accent: "#b48ead",
    success: "#a3be8c",
    error: "#bf616a",
    warning: "#ebcb8b",
    info: "#81a1c1",
    border: "#4c566a",
    selection: "#4c566a"
  },
  tokyonight: {
    label: "Tokyo Night",
    background: "#1a1b26",
    panel: "#16161e",
    raised: "#292e42",
    text: "#c0caf5",
    bright: "#ffffff",
    muted: "#565f89",
    primary: "#7aa2f7",
    accent: "#bb9af7",
    success: "#9ece6a",
    error: "#f7768e",
    warning: "#e0af68",
    info: "#7dcfff",
    border: "#3b4261",
    selection: "#33467c"
  },
  "one-dark": {
    label: "One Dark",
    background: "#282c34",
    panel: "#21252b",
    raised: "#2c313a",
    text: "#abb2bf",
    bright: "#ffffff",
    muted: "#5c6370",
    primary: "#61afef",
    accent: "#c678dd",
    success: "#98c379",
    error: "#e06c75",
    warning: "#e5c07b",
    info: "#56b6c2",
    border: "#3e4451",
    selection: "#3e4451"
  },
  solarized: {
    label: "Solarized",
    background: "#002b36",
    panel: "#073642",
    raised: "#0a3f4d",
    text: "#93a1a1",
    bright: "#eee8d5",
    muted: "#586e75",
    primary: "#268bd2",
    accent: "#6c71c4",
    success: "#859900",
    error: "#dc322f",
    warning: "#b58900",
    info: "#2aa198",
    border: "#586e75",
    selection: "#073642"
  },
  monokai: {
    label: "Monokai",
    background: "#272822",
    panel: "#1e1f1c",
    raised: "#3a3b35",
    text: "#f8f8f2",
    bright: "#ffffff",
    muted: "#75715e",
    primary: "#a6e22e",
    accent: "#f92672",
    success: "#a6e22e",
    error: "#f92672",
    warning: "#e6db74",
    info: "#66d9ef",
    border: "#49483e",
    selection: "#49483e"
  },
  matrix: {
    label: "Matrix",
    background: "#0b0f0b",
    panel: "#0f140f",
    raised: "#162016",
    text: "#b3ffb3",
    bright: "#e6ffe6",
    muted: "#3f6f3f",
    primary: "#00ff41",
    accent: "#00cc33",
    success: "#00ff41",
    error: "#ff5555",
    warning: "#ffff55",
    info: "#55ffff",
    border: "#1f3f1f",
    selection: "#1f3f1f"
  }
}

export const THEME_NAMES = Object.keys(THEMES)
export const DEFAULT_THEME = "opencode"

export function getTheme(name) {
  return THEMES[name] || THEMES[DEFAULT_THEME]
}

export function hexToRgb(hex) {
  const clean = String(hex || "").replace("#", "")
  const full = clean.length === 3 ? clean.split("").map((c) => c + c).join("") : clean
  const n = Number.parseInt(full, 16)
  if (!Number.isFinite(n)) return { r: 255, g: 255, b: 255 }
  return { r: (n >> 16) & 0xff, g: (n >> 8) & 0xff, b: n & 0xff }
}

export function ansiFg(hex) {
  const { r, g, b } = hexToRgb(hex)
  return `\x1b[38;2;${r};${g};${b}m`
}

export function ansiBg(hex) {
  const { r, g, b } = hexToRgb(hex)
  return `\x1b[48;2;${r};${g};${b}m`
}

export function paint(hex, text, { bold = false, dim = false, italic = false, underline = false, bg = null } = {}) {
  const codes = []
  if (bold) codes.push("1")
  if (dim) codes.push("2")
  if (italic) codes.push("3")
  if (underline) codes.push("4")
  if (bg) {
    const { r, g, b } = hexToRgb(bg)
    codes.push(`48;2;${r};${g};${b}`)
  }
  const { r, g, b } = hexToRgb(hex)
  codes.push(`38;2;${r};${g};${b}`)
  return `\x1b[${codes.join(";")}m${text}\x1b[0m`
}
