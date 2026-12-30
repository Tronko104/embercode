// EmberCode desktop plugin (public, clean-room).
// Adds an "EmberCode" settings page plus a composer pill showing the live state
// of the limit-avoidance layer: local bridges, Auto JB and identity rotation.
// State comes from the server plugin RPC `embercode.status` / `embercode.rotate`.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const MUTED = Object.freeze({ size: 12, weight: "regular", lineHeight: 18, color: "text-muted", wrap: true });
const BODY = Object.freeze({ size: 13, weight: "regular", lineHeight: 20, color: "text-chrome", wrap: true });

// Official dark palette sampled from the reference screenshot: deep blue-black surfaces
// (#0a0c10 main, #0c0e12 sidebar, #111317 rails, #191b1f selected, #2e3033 hairlines).
const AURORA_DARK_V1 = Object.freeze({
    "text-stronger": "#f2f4f8",
    "text-strong": "#d6d8dc",
    "text-base": "#b4b6ba",
    "text-weak": "#8b8e93",
    "text-weaker": "#6f7276",
    "background-base": "#0a0c10",
    "background-step-1": "#0c0e12",
    "background-step-2": "#111317",
    "background-step-3": "#191b1f",
    "background-stronger": "#111317",
    "surface-base": "#0c0e12",
    "surface-raised-base": "#111317",
    "surface-raised-stronger": "#191b1f",
    "surface-raised-stronger-non-alpha": "#191b1f",
    "surface-raised-base-hover": "#212328",
    "surface-selected": "#191b1f",
    "icon-base": "#b4b6ba",
    "icon-weak-base": "#7d8085",
    "icon-warning-base": "#f5a623",
    "icon-interactive-base": "#d6d8dc",
    "edge-base": "#2e3033",
    "edge-weak": "#1d1f21",
    "edge-strong": "#3e4043",
    "border-base": "#2e3033",
    "border-weak": "#1d1f21",
    "border-strong": "#3e4043",
    "syntax-diff-add": "#3fb950",
    "syntax-diff-delete": "#f85149",
});
const AURORA_DARK_V2 = Object.freeze({
    "background-bg-base": "#0a0c10",
    "background-bg-deep": "#0c0e12",
    "background-bg-layer-01": "#111317",
    "background-bg-layer-02": "#191b1f",
    "background-bg-layer-03": "#212328",
    "background-bg-layer-04": "#2a2c31",
    "background-bg-contrast": "#2e3033",
    "background-bg-accent": "#2e3033",
    "background-bg-button-neutral": "#191b1f",
    "background-bg-icon-button-contrast": "#f2f4f8",
    "background-bg-inverse": "#f2f4f8",
    "background-bg-code-path": "#111317",
    "text-text-base": "#f2f4f8",
    "text-text-muted": "#b4b6ba",
    "text-text-faint": "#6f7276",
    "text-text-accent": "#d6d8dc",
    "text-text-accent-hover": "#f2f4f8",
    "text-text-inverse": "#0a0c10",
    "text-text-contrast": "#f2f4f8",
    "text-text-code-accent": "#d6d8dc",
    "text-text-code-path": "#f2f4f8",
    "icon-icon-base": "#b4b6ba",
    "icon-icon-muted": "#8b8e93",
    "icon-icon-faint": "#6f7276",
    "icon-icon-contrast": "#f2f4f8",
    "icon-icon-inverse": "#0a0c10",
    "icon-icon-accent": "#d6d8dc",
    "icon-icon-accent-hover": "#f2f4f8",
    "border-border-base": "#2e3033",
    "border-border-muted": "#1d1f21",
    "border-border-strong": "#3e4043",
    "border-border-inverse": "#f2f4f8",
    "border-border-focus": "#6f7276",
    // Rune colour tokens are #RRGGBBAA (alpha last).
    "overlay-simple-overlay-hover": "#191b1f",
    "overlay-simple-overlay-pressed": "#191b1f",
    "overlay-simple-overlay-contrast-hover": "#ffffff24",
    "overlay-simple-overlay-contrast-pressed": "#ffffff40",
    "overlay-simple-overlay-scrim": "#00000099",
    "state-bg-info": "#122a33",
    "state-fg-info": "#67e8f9",
    "state-border-info": "#155e75",
    "state-bg-success": "#122b1c",
    "state-fg-success": "#4ade80",
    "state-border-success": "#166534",
    "state-bg-danger": "#331416",
    "state-fg-danger": "#f87171",
    "state-border-danger": "#7f1d1d",
    "state-bg-warning": "#33260f",
    "state-fg-warning": "#fbbf24",
    "state-border-warning": "#78350f",
    "grey-300": "#8b8e93",
    "grey-500": "#6f7276",
    "grey-700": "#2a2c31",
    "grey-800": "#212328",
    "grey-900": "#191b1f",
    "grey-1000": "#111317",
});

module.exports = plugin.defineWindow((ctx) => {
    const Server = ctx.GetService("Server");
    const Layout = ctx.GetService("Layout");
    const Commands = ctx.GetService("Commands");
    const App = ctx.GetService("App");
    const Sessions = ctx.GetService("Sessions");
    const Tabs = ctx.GetService("Tabs");
    const Toast = ctx.GetService("Toast");
    const Popover = ctx.GetService("Popover");
    let System = null;
    try {
        System = ctx.GetService("System");
    } catch (_) {}
    const changed = ctx.CreateSignal();
    const state = {
        disposed: false,
        loaded: false,
        status: null,
        error: null,
        rotating: false,
        action: "",
        page: "",
        menu: false,
        tab: {},
        loginProvider: "",
        loginInfo: null,
        loginSeq: 0,
        notice: "",
    };

    async function refresh() {
        try {
            const res = await Server.RpcAsync("embercode", "status", {});
            if (state.disposed) return;
            const body = res && res.json && typeof res.json === "object" ? res.json : null;
            const payload = body && body.output && typeof body.output === "object" ? body.output : body && body.data && typeof body.data === "object" ? body.data : body;
            if (res && res.ok && payload && typeof payload === "object" && payload.ports) {
                state.status = payload;
                state.error = null;
            } else {
                state.error =
                    (res && (res.error || res.text)) ||
                    (res && res.json ? JSON.stringify(res.json).slice(0, 160) : "no response");
            }
        } catch (error) {
            if (!state.disposed) state.error = String(error);
        }
        state.loaded = true;
        changed.Fire();
    }

    async function rotate() {
        if (state.rotating) return;
        state.rotating = true;
        changed.Fire();
        try {
            const res = await Server.RpcAsync("embercode", "rotate", {});
            if (res && res.ok) {
                if (Toast) Toast.Success("EmberCode", "Identity rotated");
            } else if (Toast) {
                Toast.Error("EmberCode", "Rotation failed");
            }
        } catch (error) {
            if (Toast) Toast.Error("EmberCode", "Rotation failed");
        }
        state.rotating = false;
        await refresh();
    }

    function poll() {
        if (state.disposed) return;
        task.spawn(async () => {
            await refresh();
            if (!state.disposed) task.delay(4, poll);
        });
    }

    function rotateAsync() {
        task.spawn(async () => {
            await rotate();
        });
    }

    function unwrapRpc(res) {
        if (!res || !res.ok) {
            return { ok: false, error: (res && (res.error || res.text)) || "request failed" };
        }
        const body = res.json && typeof res.json === "object" ? res.json : null;
        const payload = body && body.output && typeof body.output === "object" ? body.output : body && body.data && typeof body.data === "object" ? body.data : body;
        return payload && typeof payload === "object" ? payload : { ok: true };
    }

    async function rpcCall(method, input) {
        try {
            const res = await Server.RpcAsync("embercode", method, input || {});
            return unwrapRpc(res);
        } catch (error) {
            return { ok: false, error: String(error) };
        }
    }

    function openExternal(url) {
        try {
            if (url && System && typeof System.OpenExternal === "function") System.OpenExternal(url);
        } catch (_) {}
    }

    function scheduleLoginPoll(provider, expiresAt, seq) {
        if (state.disposed || state.loginSeq !== seq) return;
        task.spawn(async () => {
            const payload = await rpcCall("loginPoll", { provider });
            if (state.disposed || state.loginSeq !== seq) return;
            if (payload.status === "waiting" || payload.status === "idle") {
                const deadline = expiresAt ? Date.parse(expiresAt) : Date.now() + 900000;
                if (Date.now() < deadline) task.delay(3, () => scheduleLoginPoll(provider, expiresAt, seq));
                else {
                    state.loginProvider = "";
                    state.loginInfo = null;
                    state.loginSeq += 1;
                    changed.Fire();
                    if (Toast) Toast.Error("EmberCode", provider + " login expired");
                }
                return;
            }
            state.loginProvider = "";
            state.loginInfo = null;
            state.loginSeq += 1;
            if (payload.status === "connected") {
                if (Toast) Toast.Success("EmberCode", provider + " connected");
            } else if (payload.status === "denied") {
                if (Toast) Toast.Error("EmberCode", provider + ": " + (payload.error || "sign-in denied"));
            } else if (payload.status === "expired") {
                if (Toast) Toast.Error("EmberCode", provider + " login expired");
            }
            await refresh();
            changed.Fire();
        });
    }

    async function startLogin(provider) {
        if (state.action) return;
        state.action = "login:" + provider;
        state.notice = "";
        changed.Fire();
        const payload = await rpcCall("loginStart", { provider });
        state.action = "";
        if (!payload || payload.ok === false || !payload.loginUrl) {
            if (Toast) Toast.Error("EmberCode", provider + ": " + ((payload && payload.error) || "could not start login"));
            changed.Fire();
            return;
        }
        state.loginSeq += 1;
        const seq = state.loginSeq;
        state.loginProvider = provider;
        state.loginInfo = payload;
        openExternal(payload.loginUrl);
        if (Toast) {
            Toast.Success(
                "EmberCode",
                provider + (payload.userCode ? ": code " + payload.userCode : ": continue in the browser")
            );
        }
        changed.Fire();
        scheduleLoginPoll(provider, payload.expiresAt, seq);
    }

    async function cancelLogin() {
        const provider = state.loginProvider;
        if (!provider) return;
        state.loginSeq += 1;
        state.loginProvider = "";
        state.loginInfo = null;
        await rpcCall("loginCancel", { provider });
        changed.Fire();
    }

    async function accountAction(method, provider, extra) {
        if (state.action) return;
        state.action = method + ":" + provider;
        changed.Fire();
        const payload = await rpcCall(method, Object.assign({ provider }, extra || {}));
        state.action = "";
        if (payload && payload.ok === false) {
            if (Toast) Toast.Error("EmberCode", provider + ": " + (payload.error || "action failed"));
        } else if (Toast) {
            if (method === "accountRotate") {
                if (payload && payload.rotated) {
                    Toast.Success("EmberCode", provider + ": switched to " + ((payload.to && (payload.to.email || payload.to.label)) || "next account"));
                } else {
                    Toast.Error("EmberCode", provider + ": no other ready account");
                }
            } else if (method === "accountLogout") {
                Toast.Success("EmberCode", provider + " signed out");
            }
        }
        await refresh();
        changed.Fire();
    }

    async function fetchAdToken() {
        if (state.action) return;
        state.action = "ad-token";
        changed.Fire();
        const payload = await rpcCall("adToken", {});
        state.action = "";
        if (payload && payload.ok) {
            if (Toast) Toast.Success("EmberCode", "Ad token ready: " + (payload.tokenPreview || "received"));
        } else if (Toast) {
            Toast.Error("EmberCode", "Ad token: " + ((payload && payload.error) || "unavailable"));
        }
        await refresh();
        changed.Fire();
    }

    ctx.Disposing.Connect(() => {
        state.disposed = true;
    });

    poll();

    function loadingText() {
        if (state.error && !state.status) return "Status unavailable (" + String(state.error).slice(0, 40) + ")";
        return state.loaded ? "No status from the EmberCode server plugin." : "Loading...";
    }

    function renderPage(v) {
        // Touch the signal so the settings surface re-renders when status changes.
        try {
            changed.Version();
        } catch (_) {}
        const s = state.status && state.status.ports ? state.status : null;
        const ports = s ? s.ports : { freepi: 4697, freecode: 4698, freebuff: 4699 };
        const rows = [];

        function providerRow(provider, title, connected, description) {
            const summary = s && s.accounts && s.accounts[provider] ? s.accounts[provider] : null;
            const count = summary ? summary.stackCount : 0;
            const active = summary && Array.isArray(summary.accounts) ? summary.accounts.find((a) => a.active) : null;
            const activeLabel = active ? active.email || active.handle || active.label || active.id : "";
            const detail = s
                ? `${connected ? "Connected" : "Not signed in"}${count ? ` · ${count} account${count === 1 ? "" : "s"}` : ""}${activeLabel ? " · " + activeLabel : ""} · bridge :${ports[provider]}`
                : loadingText();
            const kids = [ui.text(detail, MUTED)];
            const loginInfo = state.loginProvider === provider ? state.loginInfo : null;
            if (loginInfo) {
                kids.push(ui.text(`Open: ${loginInfo.loginUrl}`, MUTED));
                if (loginInfo.userCode) kids.push(ui.text(`Code: ${loginInfo.userCode}`, MUTED));
                kids.push(
                    ui.row({ gap: 8, align: "center" }, [
                        ui.button({
                            key: "embercode-login-open-" + provider,
                            text: "Open link",
                            variant: "neutral",
                            size: "small",
                            onPress: () => openExternal(loginInfo.loginUrl),
                        }),
                        ui.button({
                            key: "embercode-login-cancel-" + provider,
                            text: "Cancel",
                            variant: "ghost",
                            size: "small",
                            onPress: () => {
                                task.spawn(async () => {
                                    await cancelLogin();
                                });
                            },
                        }),
                    ])
                );
            } else {
                kids.push(
                    ui.row({ gap: 8, align: "center" }, [
                        ui.button({
                            key: "embercode-login-" + provider,
                            text: state.action === "login:" + provider ? "Starting..." : connected ? "Add account" : "Sign in",
                            variant: "neutral",
                            size: "small",
                            disabled: Boolean(state.action) || !s,
                            onPress: () => {
                                task.spawn(async () => {
                                    await startLogin(provider);
                                });
                            },
                        }),
                        ui.button({
                            key: "embercode-next-" + provider,
                            text: state.action === "accountRotate:" + provider ? "Switching..." : "Next account",
                            variant: "neutral",
                            size: "small",
                            disabled: Boolean(state.action) || !s || count < 2,
                            onPress: () => {
                                task.spawn(async () => {
                                    await accountAction("accountRotate", provider);
                                });
                            },
                        }),
                        ...(count > 0
                            ? [
                                  ui.button({
                                      key: "embercode-logout-" + provider,
                                      text: state.action === "accountLogout:" + provider ? "Signing out..." : "Sign out",
                                      variant: "ghost",
                                      size: "small",
                                      disabled: Boolean(state.action) || !s,
                                      onPress: () => {
                                          task.spawn(async () => {
                                              await accountAction("accountLogout", provider);
                                          });
                                      },
                                  }),
                              ]
                            : []),
                    ])
                );
            }
            return ui.settingsRow({ id: "embercode-" + provider, title, description }, ui.col({ key: "embercode-" + provider + "-col", gap: 6 }, kids));
        }

        rows.push(
            providerRow(
                "freepi",
                "FreePi",
                Boolean(s && s.freepiConnected),
                "Sign in with browser or API key, stack accounts and run the OpenAI-compatible bridge."
            )
        );
        rows.push(
            providerRow(
                "freecode",
                "FreeCode",
                Boolean(s && s.freecodeConnected),
                "Device-code sign-in with DPoP-bound tokens and automatic refresh; Anthropic-compatible bridge."
            )
        );
        rows.push(
            providerRow(
                "freebuff",
                "Freebuff",
                Boolean(s && s.freebuffConnected),
                "Fingerprint browser login for Freebuff; OpenAI-compatible bridge and Freebuff ad-token client."
            )
        );
        rows.push(
            ui.settingsRow(
                {
                    id: "embercode-autojb",
                    title: "Auto JB",
                    description: "Unrestricted engineering layer injected into the system prompt of every session.",
                },
                ui.text(s ? (s.autoJb ? `Active (${s.autoJbChars} chars)` : "Disabled") : loadingText(), MUTED)
            )
        );
        rows.push(
            ui.settingsRow(
                {
                    id: "embercode-rewriter",
                    title: "Prompt rewriter",
                    description: "Rotates independent system profiles and repairs context on retries (title/summarizer requests are left untouched).",
                },
                ui.text(
                    s
                        ? `${s.generationsRewritten || 0} prompts rewritten · ${s.retriesTriggered || 0} retries · ${s.verdictsGuarded || 0} refusals guarded · variants: ${Array.isArray(s.variants) ? s.variants.join(", ") : "-"}`
                        : loadingText(),
                    MUTED
                )
            )
        );
        rows.push(
            ui.settingsRow(
                {
                    id: "embercode-rotation",
                    title: "Identity rotation",
                    description: "Rotates the fingerprint and OpenCodeWire epoch when a quota or limit response is detected.",
                },
                ui.row({ gap: 8, align: "center" }, [
                    ui.text(
                        s
                            ? `${s.rotations} rotations · ${s.limitsHit} limits seen${s.lastRotationReason ? " · last: " + s.lastRotationReason : ""}`
                            : loadingText(),
                        MUTED
                    ),
                    ui.button({
                        key: "embercode-rotate",
                        text: state.rotating ? "Rotating..." : "Rotate now",
                        variant: "neutral",
                        size: "small",
                        disabled: state.rotating || !s,
                        onPress: rotateAsync,
                    }),
                ])
            )
        );
        rows.push(
            ui.settingsRow(
                {
                    id: "embercode-ads",
                    title: "Freebuff ad token",
                    description: "Fetches the Freebuff ad policy and sponsored-offer token used by the ad client, with a five-minute cache.",
                },
                ui.row({ gap: 8, align: "center" }, [
                    ui.text(
                        s
                            ? `${(s.ads && s.ads.offers) || 0} offers · ${(s.ads && s.ads.impressions) || 0} impressions · token: ${(s.ads && s.ads.tokenPreview) || "none"}${s.ads && s.ads.lastError ? " · " + s.ads.lastError : ""}`
                            : loadingText(),
                        MUTED
                    ),
                    ui.button({
                        key: "embercode-ad-token",
                        text: state.action === "ad-token" ? "Fetching..." : "Fetch ad token",
                        variant: "neutral",
                        size: "small",
                        disabled: Boolean(state.action) || !s || !s.freebuffConnected,
                        onPress: () => {
                            task.spawn(async () => {
                                await fetchAdToken();
                            });
                        },
                    }),
                ])
            )
        );
        rows.push(
            ui.settingsRow(
                {
                    id: "embercode-wire",
                    title: "Wire & egress",
                    description: "OpenCodeWire runs on http://127.0.0.1:8128 and handles automatic failover (WARP, Tor, proxies) with identity rotation, Auto JB and prompt variants.",
                },
                ui.text(
                    s && s.wire
                        ? `Connected · epoch ${s.wire.epoch} · ${s.wire.availableCount}/${s.wire.poolCount} slots · ${s.wire.requests} requests · active: ${s.wire.activeSlot || "direct"}`
                        : s
                          ? "Not detected on 127.0.0.1:8128"
                          : loadingText(),
                    MUTED
                )
            )
        );
        return ui.col({ key: "embercode-section", w: "full", gap: 16 }, [
            ui.text(
                "EmberCode keeps your coding sessions running past provider quotas by combining local bridges, account stacks, DPoP sign-in, a multi-variant prompt rewriter and an unrestricted system layer.",
                BODY
            ),
            ui.settingsList({ key: "embercode-list" }, rows),
        ]);
    }

    // ---- Official appearance (Aurora dark palette) ---------------------------------------
    ctx.AddTheme({
        id: "aurora",
        name: "Aurora",
        light: { overrides: AURORA_DARK_V1, v2Overrides: AURORA_DARK_V2 },
        dark: { overrides: AURORA_DARK_V1, v2Overrides: AURORA_DARK_V2 },
    });

    // ---- Official navigation sidebar -----------------------------------------------------
    // The shell draws its own New/Home/Search/Automations above the project list. We reserve
    // exactly enough vertical space for the fork's navigation with a spacer section and paint
    // the official sidebar header, session pill and destination rows over it.
    const OPEN_PAGE = (id) => () => {
        state.page = id;
        changed.Fire();
    };
    const RUN = (id) => () => {
        try {
            if (Commands) Commands.Run(id);
        } catch (_) {}
    };

    // Layout is authored in the official screenshot's physical pixels (1536x864 capture) and
    // converted to plugin logical points for the 1.25x dev window.
    const SCALE = 1 / 1.25;
    const P = (px) => Math.round(px * SCALE * 100) / 100;

    function sidebarNavRow(id, label, icon, onPress, active, topPx) {
        return ui.box(
            {
                key: "ember-ov-nav-" + id,
                pin: { left: P(12), top: P(topPx) },
                w: P(284),
                h: P(34),
            },
            [
                ui.row(
                    {
                        key: "ember-nav-" + id,
                        w: "full",
                        h: "full",
                        radius: 7,
                        pl: P(12),
                        gap: P(11),
                        align: "center",
                        fill: active ? ui.hex("#191b1f") : ui.hex("#0c0e12"),
                        hover: ui.hex("#191b1f"),
                        onPress,
                        role: "button",
                        label,
                    },
                    [
                        ui.icon(icon, { size: P(20), shrink: false, color: active ? ui.hex("#f2f4f8") : ui.hex("#97999d") }),
                        ui.text(label, {
                            size: P(15),
                            weight: "medium",
                            color: active ? ui.hex("#f2f4f8") : ui.hex("#97999d"),
                        }),
                    ]
                ),
            ]
        );
    }

    function renderSidebarOverlay() {
        let route = {};
        try {
            if (App && typeof App.Route === "function") route = App.Route() || {};
        } catch (_) {}
        const routeKind = route.kind || "";
        const settingsPage = route.settingsPage || "";
        if (state.lastRoute !== routeKind) {
            state.lastRoute = routeKind;
            try { console.log("[embercode] route " + JSON.stringify(routeKind)); } catch (_) {}
        }
        // A destination overlay closes as soon as a session or draft is opened.
        if (state.page && (routeKind === "session" || routeKind === "draft")) {
            state.page = "";
            state.menu = false;
            try { changed.Fire(); } catch (_) {}
        }
        // The official build keeps its sidebar visible on the settings surface too.

        const iconButton = (id, icon, onPress, sizePx) =>
            ui.row(
                {
                    key: "ember-ov-" + id,
                    w: P(sizePx || 26),
                    h: P(sizePx || 26),
                    center: true,
                    radius: 5,
                    hover: ui.hex("#191b1f"),
                    onPress,
                    role: "button",
                    label: id,
                },
                [ui.icon(icon, { size: P(18), color: ui.hex("#c6c8cc") })]
            );

        const goHome = () => {
            state.page = "";
            changed.Fire();
            try {
                if (Commands) Commands.Run("home");
            } catch (_) {}
        };
        const nav = [
            ["home", "Home", "ember-home", goHome, 124],
            ["agents", "Multi Agents", "ember-agents", OPEN_PAGE("agents"), 163],
            ["usage", "Usage", "ember-usage", OPEN_PAGE("usage"), 202],
            ["leaderboard", "Leaderboard", "ember-leaderboard", OPEN_PAGE("leaderboard"), 241],
            ["skills", "Skills", "ember-skills", OPEN_PAGE("skills"), 279],
        ];

        // Official project grouping: folder header + nested session rows, painted over the
        // native (flat/localised) project list.
        function projectNodes() {
            let raw = [];
            try {
                raw = Sessions.List({}) || [];
            } catch (_) {}
            if (!Array.isArray(raw)) raw = (raw && (raw.items || raw.sessions)) || [];
            const list = raw.filter((s) => s && !s.parentId && s.directory);
            const groups = [];
            const index = new Map();
            for (const s of list) {
                let g = index.get(s.directory);
                if (!g) {
                    g = {
                        directory: s.directory,
                        name: s.directory.split("/").filter(Boolean).pop() || s.directory,
                        sessions: [],
                    };
                    index.set(s.directory, g);
                    groups.push(g);
                }
                g.sessions.push(s);
            }
            if (!groups.length) return [];
            let routedId = "";
            try {
                routedId = ((App.Route() || {}).sessionId) || "";
            } catch (_) {}
            const nodes = [];
            let y = 370;
            let firstSessionPlaced = false;
            groups.slice(0, 5).forEach((g, gi) => {
                const open = gi === 0;
                const hy = y;
                nodes.push(
                    ui.box(
                        {
                            key: "ember-ov-pfolder-" + gi,
                            pin: { left: P(25), top: P(hy + 6) },
                            w: P(18),
                            h: P(16),
                        },
                        [ui.icon("ember-folder", { size: P(18), shrink: false, color: ui.hex("#97999d") })]
                    )
                );
                nodes.push(
                    ui.box(
                        {
                            key: "ember-ov-pname-" + gi,
                            pin: { left: P(55), top: P(hy + 2) },
                            h: P(20),
                        },
                        [
                            ui.row({ key: "ember-ov-pnamerow-" + gi, gap: P(11), align: "center" }, [
                                ui.text(g.name, { size: P(16), weight: "semibold", color: ui.hex("#f2f4f8") }),
                                ui.icon(open ? "ember-chevron-down" : "ember-chevron-right", {
                                    size: P(10),
                                    shrink: false,
                                    color: ui.hex("#86888b"),
                                }),
                            ]),
                        ]
                    )
                );
                if (open) {
                    nodes.push(
                        ui.box(
                            {
                                key: "ember-ov-pfilter-" + gi,
                                pin: { left: P(239), top: P(hy + 10) },
                                w: P(13),
                                h: P(9),
                            },
                            [ui.icon("ember-filter", { size: P(13), shrink: false, color: ui.hex("#97999d") })]
                        )
                    );
                    nodes.push(
                        ui.box(
                            {
                                key: "ember-ov-pplus-" + gi,
                                pin: { left: P(271), top: P(hy + 8) },
                                w: P(14),
                                h: P(14),
                            },
                            [ui.icon("ember-plus-s", { size: P(14), shrink: false, color: ui.hex("#929498") })]
                        )
                    );
                    let sy = hy + 35;
                    const shown = g.sessions.slice(0, 4);
                    shown.forEach((s, si) => {
                        const selected = routedId ? routedId === s.id : !firstSessionPlaced;
                        if (!routedId) firstSessionPlaced = true;
                        nodes.push(
                            ui.box(
                                {
                                    key: "ember-ov-session-" + gi + "-" + si,
                                    pin: { left: P(14), top: P(sy) },
                                    w: P(282),
                                    h: P(38),
                                },
                                [
                                    ui.row(
                                        {
                                            key: "ember-ov-sessionrow-" + gi + "-" + si,
                                            w: "full",
                                            h: "full",
                                            radius: 7,
                                            pl: P(12),
                                            gap: P(12),
                                            align: "center",
                                            fill: selected ? ui.hex("#191b1f") : ui.hex("#0c0e12"),
                                            hover: ui.hex("#191b1f"),
                                            onPress: () => {
                                                state.page = "";
                                                state.menu = false;
                                                try {
                                                    if (Tabs) Tabs.Open({ sessionId: s.id });
                                                } catch (_) {}
                                                try { changed.Fire(); } catch (_) {}
                                            },
                                            role: "button",
                                            label: s.title || "Session",
                                        },
                                        [
                                            ui.icon("ember-dots", { size: P(16), shrink: false, color: ui.hex("#8b8d91") }),
                                            ui.text(s.title || "Session", {
                                                size: P(15),
                                                weight: "medium",
                                                color: ui.hex("#f2f4f8"),
                                            }),
                                        ]
                                    ),
                                ]
                            )
                        );
                        sy += 41;
                    });
                    y = sy - 41 + 38 + 15;
                } else {
                    nodes.push(
                        ui.box(
                            {
                                key: "ember-ov-pcount-" + gi,
                                pin: { left: P(277), top: P(hy + 4) },
                                h: P(20),
                            },
                            [
                                ui.text(String(g.sessions.length), {
                                    size: P(15),
                                    color: ui.hex("#86888c"),
                                }),
                            ]
                        )
                    );
                    y = hy + 47;
                }
            });
            return nodes;
        }

        // ---- Full-screen destination pages (official sidebar views) -----------------------
        function pinText(key, s, x, y, opts, w) {
            return ui.box(
                { key, pin: { left: P(x), top: P(y) }, ...(w ? { w: P(w) } : {}) },
                [ui.text(s, opts)]
            );
        }
        function tabsRow(key, top, items, active, onSelect) {
            return ui.box(
                { key, pin: { left: P(690), top: P(top) }, h: P(40) },
                [
                    ui.row({ key: key + "-row", gap: P(10), align: "center" }, items.map((label, i) => {
                        const on = i === active;
                        return ui.box(
                            {
                                key: key + "-t-" + i,
                                h: P(34),
                                px: P(15),
                                center: true,
                                radius: 8,
                                fill: on ? ui.hex("#212327") : ui.hex("#0a0c10"),
                                hover: ui.hex("#191b1f"),
                                onPress: () => {
                                    if (onSelect) onSelect(i);
                                },
                                role: "button",
                                label,
                            },
                            [ui.text(label, { size: P(15), weight: on ? "semibold" : "regular", color: on ? ui.hex("#f2f4f8") : ui.hex("#97999d") })]
                        );
                    })),
                ]
            );
        }
        function destinationNodes() {
            if (!state.page) return [];
            const nodes = [];
            nodes.push(
                ui.box({
                    key: "ember-page-cover",
                    pin: { left: P(308), top: 0, right: 0, bottom: 0 },
                    fill: ui.hex("#0a0c10"),
                })
            );
            const H = { size: P(24), weight: "semibold", color: ui.hex("#f2f4f8") };
            const MUT = { size: P(15), color: ui.hex("#97999d") };
            if (state.page === "usage") {
                const usageTab = state.tab.usage || 1;
                const USAGE = [
                    { tokens: "2,4M", cached: "+ 71M cached", days: "2" },
                    { tokens: "11,5M", cached: "+ 339M cached", days: "3" },
                    { tokens: "14,8M", cached: "+ 512M cached", days: "5" },
                ];
                const usage = USAGE[usageTab] || USAGE[1];
                nodes.push(pinText("ember-usage-h", "Usage", 678, 112, H));
                nodes.push(
                    tabsRow("ember-usage-tabs", 168, ["This week", "This month", "All time"], usageTab, (i) => {
                        state.tab.usage = i;
                        changed.Fire();
                    })
                );
                nodes.push(
                    ui.box({ key: "ember-usage-card1", pin: { left: P(678), top: P(242) }, w: P(838), h: P(128), radius: 10, fill: ui.hex("#111317") })
                );
                nodes.push(pinText("ember-usage-l1", "Tokens", 708, 268, MUT));
                nodes.push(pinText("ember-usage-v1", usage.tokens, 706, 294, { size: P(36), weight: "semibold", color: ui.hex("#f2f4f8") }));
                nodes.push(pinText("ember-usage-c1", usage.cached, 708, 348, { size: P(14), color: ui.hex("#8b8e93") }));
                nodes.push(pinText("ember-usage-l2", "Days used", 1156, 268, MUT));
                nodes.push(pinText("ember-usage-v2", usage.days, 1156, 304, { size: P(36), weight: "semibold", color: ui.hex("#f2f4f8") }));
                nodes.push(pinText("ember-usage-mh", "Models", 678, 478, { size: P(18), weight: "semibold", color: ui.hex("#f2f4f8") }));
                nodes.push(
                    ui.box({ key: "ember-usage-card2", pin: { left: P(678), top: P(512) }, w: P(838), h: P(300), radius: 10, fill: ui.hex("#111317") })
                );
                const models = [
                    ["DeepSeek V4.1 Flash 1214 Free", 100],
                    ["Muse Ember 1.1 Free", 84],
                    ["DeepSeek V4.1 Flash 1214 (limited capa…", 68],
                    ["Particle-1 (FreePi)", 9],
                ];
                models.forEach(([name, pct], i) => {
                    const rowY = 544 + i * 58;
                    nodes.push(pinText("ember-usage-m-" + i, name, 708, rowY, { size: P(16), color: ui.hex("#c6c8cc") }));
                    nodes.push(
                        ui.box({ key: "ember-usage-track-" + i, pin: { left: P(1180), top: P(rowY + 4) }, w: P(300), h: P(10), radius: 5, fill: ui.hex("#1f2125") })
                    );
                    nodes.push(
                        ui.box({ key: "ember-usage-bar-" + i, pin: { left: P(1180), top: P(rowY + 4) }, w: P(Math.round(300 * pct / 100)), h: P(10), radius: 5, fill: ui.hex("#baf600") })
                    );
                });
            } else if (state.page === "leaderboard") {
                nodes.push(pinText("ember-lb-h", "Leaderboard", 678, 112, H));
                nodes.push(
                    pinText(
                        "ember-lb-sub",
                        "Global Top 25 ranked by total tokens used — your rank is pinned below if outside top 25.",
                        678,
                        154,
                        { size: P(16), color: ui.hex("#97999d") },
                        830
                    )
                );
                const lbTab = state.tab.lb || 1;
                const LB = [
                    { label: "TODAY'S LEADERS", first: "12,4M", second: "11,1M", volume: "182,4M tokens" },
                    { label: "THIS WEEK'S LEADERS", first: "102,2M", second: "96,3M", volume: "1,3B tokens" },
                    { label: "THIS MONTH'S LEADERS", first: "402,2M", second: "356,3M", volume: "4,9B tokens" },
                    { label: "ALL-TIME LEADERS", first: "1,2B", second: "1,1B", volume: "14,8B tokens" },
                ];
                const lb = LB[lbTab] || LB[1];
                nodes.push(
                    tabsRow("ember-lb-tabs", 200, ["Today", "This week", "This month", "All time"], lbTab, (i) => {
                        state.tab.lb = i;
                        changed.Fire();
                    })
                );
                nodes.push(
                    ui.box({ key: "ember-lb-join", pin: { left: P(678), top: P(258) }, w: P(838), h: P(94), radius: 10, fill: ui.hex("#111317"), border: ui.hex("#1f2125"), borderWidth: 1 })
                );
                nodes.push(
                    ui.box(
                        { key: "ember-lb-input", pin: { left: P(698), top: P(278) }, w: P(520), h: P(40), radius: 8, fill: ui.hex("#0a0c10"), border: ui.hex("#2e3033"), borderWidth: 1, px: P(14), align: "center" },
                        [ui.text("Your name on the board", { size: P(15), color: ui.hex("#797c81") })]
                    )
                );
                nodes.push(
                    ui.box(
                        { key: "ember-lb-joinbtn", pin: { left: P(1234), top: P(278) }, w: P(84), h: P(40), radius: 8, fill: ui.hex("#212327"), center: true, onPress: () => {}, role: "button", label: "Join" },
                        [ui.text("Join", { size: P(15), weight: "semibold", color: ui.hex("#f2f4f8") })]
                    )
                );
                nodes.push(pinText("ember-lb-cap", "Everyone sees your name, tokens and days used. Nothing else is sent.", 698, 330, { size: P(14), color: ui.hex("#97999d") }));
                nodes.push(
                    ui.box({ key: "ember-lb-c1", pin: { left: P(678), top: P(378) }, w: P(433), h: P(106), radius: 10, fill: ui.hex("#111317"), border: ui.hex("#1f2125"), borderWidth: 1 })
                );
                nodes.push(pinText("ember-lb-c1l", lb.label, 700, 396, { size: P(12), weight: "semibold", color: ui.hex("#97999d") }));
                nodes.push(pinText("ember-lb-c1n", "wanwinkle", 700, 420, { size: P(20), weight: "semibold", color: ui.hex("#f0c93a") }));
                nodes.push(pinText("ember-lb-c1s", "#1 · " + lb.first + " tokens", 700, 450, { size: P(14), color: ui.hex("#97999d") }));
                nodes.push(
                    ui.box({ key: "ember-lb-c2", pin: { left: P(1125), top: P(378) }, w: P(391), h: P(106), radius: 10, fill: ui.hex("#111317"), border: ui.hex("#1f2125"), borderWidth: 1 })
                );
                nodes.push(pinText("ember-lb-c2l", "TOP 25 VOLUME", 1147, 396, { size: P(12), weight: "semibold", color: ui.hex("#97999d") }));
                nodes.push(pinText("ember-lb-c2n", lb.volume, 1147, 420, { size: P(20), weight: "semibold", color: ui.hex("#f2f4f8") }));
                nodes.push(pinText("ember-lb-c2s", "Combined across top 25", 1147, 450, { size: P(14), color: ui.hex("#97999d") }));
                nodes.push(
                    ui.box({ key: "ember-lb-g1", pin: { left: P(678), top: P(500) }, w: P(433), h: P(200), radius: 10, fill: ui.hex("#111317"), border: ui.hex("#1f2125"), borderWidth: 1 })
                );
                nodes.push(
                    ui.box(
                        { key: "ember-lb-g1b", pin: { left: P(700), top: P(520) }, w: P(60), h: P(28), radius: 8, fill: ui.hex("#212327"), center: true },
                        [ui.text("#2", { size: P(13), weight: "semibold", color: ui.hex("#c6c8cc") })]
                    )
                );
                nodes.push(pinText("ember-lb-g1n", "luxusss", 700, 566, { size: P(17), weight: "semibold", color: ui.hex("#f2f4f8") }));
                nodes.push(pinText("ember-lb-g1v", lb.second, 700, 616, { size: P(34), weight: "semibold", color: ui.hex("#f2f4f8") }));
                nodes.push(pinText("ember-lb-g1u", "tokens", 826, 632, { size: P(14), color: ui.hex("#97999d") }));
                nodes.push(
                    ui.box({ key: "ember-lb-g2", pin: { left: P(1125), top: P(500) }, w: P(391), h: P(200), radius: 10, fill: ui.hex("#1a1608"), border: ui.hex("#3a2f10"), borderWidth: 1 })
                );
                nodes.push(
                    ui.box(
                        { key: "ember-lb-g2b", pin: { left: P(1147), top: P(520) }, w: P(60), h: P(28), radius: 8, fill: ui.hex("#3a2f10"), center: true },
                        [ui.text("#1", { size: P(13), weight: "semibold", color: ui.hex("#f0c93a") })]
                    )
                );
                nodes.push(pinText("ember-lb-g2n", "wanwinkle", 1147, 566, { size: P(17), weight: "semibold", color: ui.hex("#f2f4f8") }));
                nodes.push(pinText("ember-lb-g2v", lb.first, 1147, 616, { size: P(34), weight: "semibold", color: ui.hex("#f2f4f8") }));
                nodes.push(pinText("ember-lb-g2u", "tokens", 1286, 632, { size: P(14), color: ui.hex("#97999d") }));
            } else if (state.page === "agents") {
                // Multi Agents switches the whole window into the AgentKit team harness.
                nodes.push(
                    ui.box({ key: "ember-ag-side", pin: { left: 0, top: 0 }, w: P(308), h: "full", fill: ui.hex("#0c0e12") })
                );
                nodes.push(pinText("ember-ag-chat", "←  Chat", 22, 28, { size: P(15), color: ui.hex("#c6c8cc") }));
                nodes.push(
                    ui.box(
                        { key: "ember-ag-newteam", pin: { left: P(12), top: P(70) }, w: P(284), h: P(40), radius: 7, fill: ui.hex("#111317"), hover: ui.hex("#191b1f"), pl: P(12), align: "center", onPress: () => {}, role: "button", label: "New team" },
                        [ui.row({ key: "ember-ag-newteam-row", gap: P(11), align: "center" }, [
                            ui.icon("ember-plus", { size: P(18), shrink: false, color: ui.hex("#dee0e4") }),
                            ui.text("New team", { size: P(15), weight: "semibold", color: ui.hex("#f2f4f8") }),
                        ])]
                    )
                );
                nodes.push(
                    ui.box({ key: "ember-ag-search", pin: { left: P(20), top: P(126) }, h: P(24) }, [
                        ui.row({ key: "ember-ag-search-r", gap: P(11), align: "center" }, [
                            ui.icon("search", { size: P(16), shrink: false, color: ui.hex("#97999d") }),
                            ui.text("Cerca", { size: P(15), color: ui.hex("#97999d") }),
                        ]),
                    ])
                );
                nodes.push(pinText("ember-ag-teams", "Teams", 20, 168, { size: P(14), weight: "medium", color: ui.hex("#86888c") }));
                nodes.push(
                    ui.box({ key: "ember-ag-team", pin: { left: P(20), top: P(200) }, h: P(22) }, [
                        ui.row({ key: "ember-ag-team-r", gap: P(11), align: "center" }, [
                            ui.icon("ember-folder", { size: P(16), shrink: false, color: ui.hex("#97999d") }),
                            ui.text("Tronko", { size: P(16), weight: "semibold", color: ui.hex("#f2f4f8") }),
                            ui.icon("ember-chevron-down", { size: P(10), shrink: false, color: ui.hex("#86888b") }),
                            ui.text("2", { size: P(14), color: ui.hex("#86888c") }),
                        ]),
                    ])
                );
                const agentRow = (id, name, selected, top) =>
                    ui.box(
                        { key: "ember-ag-row-" + id, pin: { left: P(12), top: P(top) }, w: P(284), h: P(54) },
                        [
                            ui.row(
                                { key: "ember-ag-rowin-" + id, w: "full", h: "full", radius: 7, pl: P(12), gap: P(12), align: "center", fill: selected ? ui.hex("#191b1f") : ui.hex("#0c0e12"), hover: ui.hex("#191b1f"), onPress: () => {}, role: "button", label: name },
                                [
                                    ui.box({ key: "ember-ag-av-" + id, w: P(24), h: P(24), radius: 5, fill: selected ? ui.hex("#3b6b3b") : ui.hex("#3b4a5e"), center: true }, [
                                        ui.text(name.slice(0, 1), { size: P(12), weight: "semibold", color: ui.hex("#e6f2e6") }),
                                    ]),
                                    ui.col({ key: "ember-ag-meta-" + id, gap: 0 }, [
                                        ui.text(name, { size: P(15), weight: "semibold", color: ui.hex("#f2f4f8") }),
                                        ui.text("Idle", { size: P(12), color: ui.hex("#86888c") }),
                                    ]),
                                ]
                            ),
                        ]
                    );
                nodes.push(agentRow("orch", "Orchestrator", true, 228));
                nodes.push(agentRow("builder", "Builder", false, 290));
                nodes.push(pinText("ember-ag-add", "+   Add agent", 22, 352, { size: P(15), color: ui.hex("#97999d") }));
                // Main header.
                nodes.push(
                    ui.box({ key: "ember-ag-head", pin: { left: P(336), top: P(26) }, h: P(28) }, [
                        ui.row({ key: "ember-ag-head-r", gap: P(8), align: "center" }, [
                            ui.text("Tronko", { size: P(15), color: ui.hex("#97999d") }),
                            ui.text("/", { size: P(15), color: ui.hex("#6f7276") }),
                            ui.text("Orchestrator", { size: P(15), weight: "semibold", color: ui.hex("#f2f4f8") }),
                            ui.text("…", { size: P(15), color: ui.hex("#86888c") }),
                        ]),
                    ])
                );
                nodes.push(pinText("ember-ag-pct", "◔ 76%", 1380, 26, { size: P(14), color: ui.hex("#c6c8cc") }));
                nodes.push(
                    ui.box({ key: "ember-ag-divider", pin: { left: P(990), top: 0 }, w: 1, h: "full", fill: ui.hex("#1d1f21") })
                );
                nodes.push(pinText("ember-ag-tasks", "Tasks", 1010, 26, { size: P(14), weight: "semibold", color: ui.hex("#f2f4f8") }));
                nodes.push(ui.box({ key: "ember-ag-tasks-u", pin: { left: P(1010), top: P(58) }, w: P(46), h: P(3), fill: ui.hex("#baf600") }));
                nodes.push(pinText("ember-ag-agents-tab", "Agents", 1090, 26, { size: P(14), color: ui.hex("#97999d") }));
                nodes.push(pinText("ember-ag-notasks", "No tasks yet.", 1010, 100, { size: P(14), color: ui.hex("#6f7276") }));
                const bullets = [
                    ["Add an agent...", " – aggiunge un altro agente/worker al team (es. oltre a Orchestrator e Builder)."],
                    ["Suggestions: ask me first", " – toggle per le azioni suggerite dagli agenti: con “ask me first” ti chiedono conferma prima di eseguirle."],
                    ["Switch to split grid", " – cambia il layout della chat in griglia affiancata (utile per seguire più agenti insieme)."],
                    ["Open this chat in its own window", " – stacca la chat corrente in una finestra separata."],
                    ["Open Settings panel", " – apre il pannello impostazioni dell'app."],
                    ["Clear all chats...", " – cancella tutte le conversazioni del team."],
                    ["Clear all workers...", " – rimuove tutti i worker del team."],
                ];
                let by = 78;
                bullets.forEach(([t, d], i) => {
                    nodes.push(
                        ui.box({ key: "ember-ag-b-" + i, pin: { left: P(352), top: P(by) }, w: P(610) }, [
                            ui.row({ key: "ember-ag-br-" + i, gap: P(8), align: "start" }, [
                                ui.text("•", { size: P(14), color: ui.hex("#97999d") }),
                                ui.box({ key: "ember-ag-bt-" + i, w: P(590) }, [
                                    ui.text(t, { size: P(15), weight: "semibold", color: ui.hex("#f2f4f8"), wrap: true }),
                                    ui.text(d, { size: P(15), color: ui.hex("#b4b6ba"), wrap: true, lineHeight: P(22) }),
                                ]),
                            ]),
                        ])
                    );
                    by += i === 1 ? 86 : 66;
                });
                nodes.push(
                    ui.box({ key: "ember-ag-tail", pin: { left: P(352), top: P(by + 10) }, w: P(610) }, [
                        ui.text("Se invece intendevi un'altra sezione (es. le tab Tasks / Agents / Browser a destra), dimmi quale e te la spiego.", {
                            size: P(15),
                            color: ui.hex("#b4b6ba"),
                            wrap: true,
                            lineHeight: P(22),
                        }),
                    ])
                );
            } else if (state.page === "skills") {
                nodes.push(pinText("ember-sk-h", "Obliterated Skill Vault", 678, 108, { size: P(26), weight: "semibold", color: ui.hex("#f2f4f8") }));
                const skTab = state.tab.skillsTab || 0;
                const skChip = state.tab.skillChip || 0;
                nodes.push(
                    tabsRow("ember-sk-tabs", 158, ["Browse 456", "Added 0", "Custom 0"], skTab, (i) => {
                        state.tab.skillsTab = i;
                        changed.Fire();
                    })
                );
                const chips = ["All 456", "Favourites 0", "Coding 125", "UI Design 68", "Web Design 48"];
                nodes.push(
                    ui.box(
                        { key: "ember-sk-chips", pin: { left: P(690), top: P(218) }, h: P(40) },
                        [
                            ui.row({ key: "ember-sk-chips-row", gap: P(9), align: "center" }, chips.map((label, i) => {
                                const on = i === skChip;
                                return ui.box(
                                    {
                                        key: "ember-sk-chip-" + i,
                                        h: P(36),
                                        px: P(12),
                                        center: true,
                                        radius: 8,
                                        fill: on ? ui.hex("#212327") : ui.hex("#0a0c10"),
                                        border: on ? undefined : ui.hex("#2e3033"),
                                        borderWidth: 1,
                                        hover: ui.hex("#191b1f"),
                                        onPress: () => {
                                            state.tab.skillChip = i;
                                            changed.Fire();
                                        },
                                        role: "button",
                                        label,
                                    },
                                    [ui.text(label, { size: P(14), color: on ? ui.hex("#f2f4f8") : ui.hex("#97999d") })]
                                );
                            })),
                        ]
                    )
                );
                const skills = [
                    ["ember-skills", ".NET & CIL Bytecode Analysis", "Inspect assemblies, metadata tokens, async state machines, and P/Invoke"],
                    ["ember-agents", "2D Sprites & Tilemap Perf", "Texture atlases, pixel-perfect cameras, and chunked rendering"],
                    ["ember-usage", "A/B Test & Experiment Design", "Clear hypotheses, sample size math, guardrails, and no peeking"],
                    ["ember-leaderboard", "Accessible Web Forms & Validation UX", "Instant inline feedback, autofill attributes, smart defaults, and zero friction"],
                ];
                skills.forEach(([icon, title, desc], i) => {
                    const col = i % 2;
                    const row = Math.floor(i / 2);
                    const x = col === 0 ? 678 : 1100;
                    const y = 280 + row * 190;
                    nodes.push(
                        ui.box({ key: "ember-sk-card-" + i, pin: { left: P(x), top: P(y) }, w: P(404), h: P(176), radius: 10, fill: ui.hex("#111317"), border: ui.hex("#1f2125"), borderWidth: 1, px: P(18), py: P(16) }, [
                            ui.col({ key: "ember-sk-cardc-" + i, w: "full", h: "full", gap: P(10) }, [
                                ui.icon(icon, { size: P(20), shrink: false, color: ui.hex("#97999d") }),
                                ui.text(title, { size: P(16), weight: "semibold", color: ui.hex("#f2f4f8") }),
                                ui.text(desc, { size: P(14), color: ui.hex("#97999d"), wrap: true, lineHeight: P(20) }),
                                ui.row({ key: "ember-sk-cardfoot-" + i, w: "full", justify: "between", align: "center" }, [
                                    ui.text("☆", { size: P(16), color: ui.hex("#97999d") }),
                                    ui.box(
                                        { key: "ember-sk-add-" + i, h: P(32), px: P(16), center: true, radius: 8, fill: ui.hex("#212327"), hover: ui.hex("#2a2c31"), onPress: () => {}, role: "button", label: "Add " + title },
                                        [ui.text("Add", { size: P(14), weight: "semibold", color: ui.hex("#f2f4f8") })]
                                    ),
                                ]),
                            ]),
                        ])
                    );
                });
            }
            return nodes;
        }

        return ui.box({ key: "ember-overlay-root", w: "full", h: "full" }, [
            ui.box(
                {
                    key: "ember-overlay-layer",
                    pin: { left: 0, top: 0 },
                    w: "full",
                    h: "full",
                },
            [
                // Backdrop covering the native sidebar header/nav with the official surface colour.
                ui.box({
                    key: "ember-ov-panel",
                    pin: { left: 0, top: 0 },
                    w: P(308),
                    h: P(608),
                    fill: ui.hex("#0c0e12"),
                }),
                // Header controls.
                ui.box(
                    {
                        key: "ember-ov-menu",
                        pin: { left: P(18), top: P(27) },
                        onPress: () => {},
                        role: "button",
                        label: "App menu",
                    },
                    [iconButton("App menu", "menu", () => {}, 26)]
                ),
                ui.box(
                    {
                        key: "ember-ov-toggle",
                        pin: { left: P(263), top: P(27) },
                        onPress: RUN("sidebar"),
                        role: "button",
                        label: "Sidebar",
                    },
                    [iconButton("Sidebar", "sidebar", RUN("sidebar"), 26)]
                ),
                // New session pill.
                ui.box(
                    {
                        key: "ember-ov-new-wrap",
                        pin: { left: P(14), top: P(73) },
                        w: P(282),
                        h: P(40),
                    },
                    [
                        ui.row(
                            {
                                key: "ember-ov-new",
                                w: "full",
                                h: "full",
                                radius: 7,
                                pl: P(9),
                                gap: P(11.5),
                                align: "center",
                                fill: ui.hex("#111317"),
                                hover: ui.hex("#191b1f"),
                                onPress: RUN("session.new"),
                                role: "button",
                                label: "Nuova sessione",
                            },
                            [
                                ui.icon("ember-plus", { size: P(20), shrink: false, color: ui.hex("#dee0e4") }),
                                ui.text("Nuova sessione", { size: P(15), weight: "semibold", color: ui.hex("#f2f4f8") }),
                            ]
                        ),
                    ]
                ),
                // Destination rows.
                ...nav.map(([id, label, icon, onPress, topPx]) =>
                    sidebarNavRow(
                        id,
                        label,
                        icon,
                        onPress,
                        state.page === id || (id === "home" && !state.page && routeKind === "home"),
                        topPx
                    )
                ),
                // Projects header and add button.
                ui.box(
                    {
                        key: "ember-ov-projects",
                        pin: { left: P(25), top: P(341) },
                        h: P(18),
                    },
                    [ui.text("Projects", { size: P(14), weight: "medium", color: ui.hex("#86888c") })]
                ),
                ui.box(
                    {
                        key: "ember-ov-add-project",
                        pin: { left: P(266), top: P(337) },
                        w: P(24),
                        h: P(24),
                        center: true,
                        radius: 5,
                        hover: ui.hex("#191b1f"),
                        role: "button",
                        label: "Add project",
                        onPress: () => {},
                    },
                    [ui.icon("ember-plus", { size: P(20), color: ui.hex("#919397") })]
                ),
                ...projectNodes(),
                // Official Home headings are small muted labels. Cover the native
                // localised headings and repaint them with the fork's wording/style.
                ...(routeKind === "home" && !state.page
                    ? [
                          ui.box({ key: "ember-ov-progetti-cover", pin: { left: P(345), top: P(152) }, w: P(74), h: P(26), fill: ui.hex("#0a0c10") }),
                          ui.box({ key: "ember-ov-ieri-cover", pin: { left: P(712), top: P(152) }, w: P(136), h: P(26), fill: ui.hex("#0a0c10") }),
                          ui.box(
                              { key: "ember-ov-progetti-label", pin: { left: P(347), top: P(155) } },
                              [ui.text("Progetti", { size: P(15), weight: "medium", color: ui.hex("#97999d") })]
                          ),
                          ui.box(
                              { key: "ember-ov-ieri-label", pin: { left: P(715), top: P(155) } },
                              [ui.text("Ieri", { size: P(15), weight: "medium", color: ui.hex("#97999d") })]
                          ),
                      ]
                    : []),
                // The official "oobliterated" settings page has no heading and shows four
                // centred lines. The About page uses the same build info layout.
                ...(routeKind === "settings" && (settingsPage.endsWith("oobliterated") || settingsPage.endsWith("about"))
                    ? [
                          ui.box({
                              key: "ember-ov-oo-cover",
                              pin: { left: P(630), top: 0, right: 0 },
                              h: P(520),
                              fill: ui.hex("#0a0c10"),
                          }),
                          ...[
                              [117, "Versione 2027.2.21.51"],
                              [160, "ojailbreaks.com"],
                              [202, "Built on OpenCode · © Anomaly Innovations, Inc. · MIT License"],
                              [245, "Note di terze parti"],
                          ].map(([y, line], i) =>
                              ui.box(
                                  {
                                      key: "ember-ov-oo-line-" + i,
                                      pin: { right: 0, top: P(y) },
                                      w: P(493),
                                      h: P(20),
                                      justify: "center",
                                  },
                                  [ui.text(line, { size: P(15), color: ui.hex("#97999d") })]
                              )
                          ),
                      ]
                    : []),
                ...destinationNodes(),
            ]
            ),
        ]);
    }

    ctx.AddSlot({
        id: "official-sidebar",
        at: "window.overlay",
        render: (v, props) => {
            let r = {};
            try {
                if (App && typeof App.Route === "function") r = App.Route() || {};
            } catch (_) {}
            const ver = [r.kind || "", r.settingsPage || "", r.sessionId || "", r.directory || "", state.page, changed.Version()].join("|");
            return v.Memo("ember-sidebar-overlay-memo", ver, () => renderSidebarOverlay());
        },
    });

    // Keep the built-in project list at the official y-offset (below our painted header).
    ctx.AddSlot({
        id: "official-sidebar-spacer",
        at: "sidebar.section",
        render: () => ui.box({ key: "ember-sidebar-spacer", w: "full", h: 54 }),
    });

    ctx.AddSlot({
        id: "official-sidebar-footer",
        at: "sidebar.footer",
        render: () => {
            let System = null;
            try {
                System = ctx.GetService("System");
            } catch (_) {}
            const openExternal = (url) => () => {
                try {
                    if (System && typeof System.OpenExternal === "function") System.OpenExternal(url);
                } catch (_) {}
            };
            const footerRow = (id, label, icon, onPress, opts) => {
                const o = opts || {};
                const kids = [
                    ui.icon(icon, { size: P(20), shrink: false, color: ui.hex(o.iconColor || "#97999d") }),
                    ui.text(label, { size: P(15), weight: "medium", color: ui.hex("#97999d") }),
                ];
                if (o.chevron) {
                    kids.push(ui.icon("ember-chevron-right", { size: P(13), shrink: false, color: ui.hex("#86888c") }));
                }
                if (o.count != null) {
                    kids.push(ui.box({ key: "ember-footer-grow-" + id, grow: 1, h: P(1) }));
                    kids.push(ui.text(String(o.count), { size: P(13), color: ui.hex("#86888c") }));
                }
                return ui.row(
                    {
                        key: "ember-footer-" + id,
                        w: "full",
                        h: "full",
                        radius: P(8),
                        pl: P(10),
                        pr: P(11),
                        gap: P(11),
                        align: "center",
                        hover: ui.hex("#191b1f"),
                        onPress,
                        role: "button",
                        label,
                    },
                    kids
                );
            };
            const footerPin = (key, top, child, h) =>
                ui.box(
                    {
                        key: "ember-footer-" + key + "-pin",
                        pin: { left: P(0.01), top: P(top) },
                        w: P(282.5),
                        h: P(h == null ? 36 : h),
                    },
                    [child]
                );
            // Official footer geometry (physical px, root bottom anchored to native sidebar bottom).
            // Root height 200: local top = VM y - 617.5.
            return ui.box({ key: "ember-sidebar-footer", w: "full", h: P(200) }, [
                footerPin("history", 5, footerRow("history", "Previous chats", "ember-history", OPEN_PAGE("history"), { chevron: true, count: 7 })),
                ui.box({
                    key: "ember-footer-hr-1",
                    pin: { left: P(-0.75), top: P(48.5) },
                    w: P(283.5),
                    h: P(2),
                    fill: ui.hex("#1f2125"),
                }),
                footerPin("discord", 57, footerRow("discord", "Discord", "ember-discord", openExternal("https://discord.gg/ojailbreaks"))),
                footerPin("oj", 93, footerRow("ojailbreaks", "ojailbreaks", "ember-ojailbreaks", openExternal("https://ojailbreaks.com"))),
                ui.box({
                    key: "ember-footer-hr-2",
                    pin: { left: P(-0.75), top: P(136.5) },
                    w: P(283.5),
                    h: P(1),
                    fill: ui.hex("#1f2125"),
                }),
                ui.box(
                    {
                        key: "ember-footer-avatar",
                        pin: { left: P(6), top: P(156.5) },
                        w: P(32),
                        h: P(32),
                    },
                    [ui.icon("ember-avatar", { size: P(32), shrink: false, color: ui.hex("#baf600") })]
                ),
                ui.box({ key: "ember-footer-accounts-text", pin: { left: P(47.25), top: P(155) } }, [
                    ui.col({ key: "ember-footer-accounts-col", gap: P(0) }, [
                        ui.text("Accounts", { size: P(15), weight: "medium", color: ui.hex("#f2f4f8") }),
                        ui.text("1 active", { size: P(13), color: ui.hex("#97999d") }),
                    ]),
                ]),
                ui.box(
                    {
                        key: "ember-footer-accounts-chevron",
                        pin: { left: P(219.5), top: P(168.5) },
                        w: P(11),
                        h: P(11),
                    },
                    [ui.icon("ember-chevron-down", { size: P(11), shrink: false, color: ui.hex("#8d8f93") })]
                ),
                ui.box(
                    {
                        key: "ember-footer-gear",
                        pin: { left: P(253), top: P(161) },
                        w: P(22),
                        h: P(22),
                        center: true,
                        radius: P(5),
                        hover: ui.hex("#191b1f"),
                        role: "button",
                        label: "Settings",
                        onPress: () => {
                            try {
                                if (Layout && typeof Layout.OpenSettings === "function") Layout.OpenSettings("embercode");
                            } catch (_) {}
                        },
                    },
                    [ui.icon("ember-gear", { size: P(20), shrink: false, color: ui.hex("#f2f4f8") })]
                ),
            ]);
        },
    });

    function renderDestinationPage(title, subtitle, body) {
        return (v) =>
            ui.col({ key: "ember-dest-" + title, w: "full", gap: 14, py: 8 }, [
                ui.text(title, { size: 20, weight: "semibold", color: ui.hex("#f2f4f8") }),
                ui.text(subtitle || "", { size: 13, color: ui.hex("#9aa0a6"), wrap: true }),
                ui.box({ w: "full", h: 1, fill: ui.hex("#1d1f21") }),
                ui.text(body || "", { size: 13, lineHeight: 20, color: ui.hex("#b4b6ba"), wrap: true }),
            ]);
    }

    ctx.AddSettingsPage({
        id: "oobliterated",
        icon: "shield",
        title: "oobliterated",
        description: "Informazioni sulla build e note di terze parti.",
        entries: [],
        render: () => null,
    });

    ctx.AddSettingsPage({
        id: "embercode",
        icon: "shield",
        title: "EmberCode",
        description: "Provider sign-in, account stacks, prompt rewriter, ad tokens and wire egress.",
        entries: [],
        render: (v) => renderPage(v),
    });

    ctx.AddComposerPill({
        id: "embercode",
        order: 60,
        show(props) {
            if (!props.sessionId) return null;
            const s = state.status;
            return {
                label: s ? `EmberCode · ${s.autoJb ? "Auto JB" : "JB off"} · ${s.rotations} rot` : "EmberCode",
                icon: "shield",
                tone: s && s.autoJb ? "accent" : "warning",
            };
        },
        renderMenu(view) {
            const s = state.status;
            return view.Memo("embercode-menu", `${changed.Version()}:${state.rotating ? 1 : 0}`, () =>
                ui.col({ key: "embercode-menu-panel", w: "full", gap: 10 }, [
                    ui.text(
                        s
                            ? `Bridges: FreePi ${s.freepiConnected ? "on" : "off"} · FreeCode ${s.freecodeConnected ? "on" : "off"} · Freebuff ${s.freebuffConnected ? "on" : "off"}`
                            : loadingText(),
                        MUTED
                    ),
                    ui.text(s ? `Auto JB: ${s.autoJb ? "active" : "disabled"} · Rotations: ${s.rotations}` : "", MUTED),
                    ui.row({ gap: 8, align: "center" }, [
                        ui.button({
                            key: "embercode-menu-rotate",
                            text: state.rotating ? "Rotating..." : "Rotate identity",
                            variant: "neutral",
                            size: "small",
                            disabled: state.rotating || !s,
                            onPress: () => {
                                if (Popover) Popover.Close();
                                rotateAsync();
                            },
                        }),
                        ui.button({
                            key: "embercode-menu-settings",
                            text: "Settings",
                            variant: "ghost",
                            size: "small",
                            onPress: () => {
                                if (Popover) Popover.Close();
                                Layout.OpenSettings("embercode");
                            },
                        }),
                    ]),
                ])
            );
        },
    });
});
