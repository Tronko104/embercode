// EmberCode desktop plugin (public, clean-room).
// Adds an "EmberCode" settings page plus a composer pill showing the live state
// of the limit-avoidance layer: local bridges, Auto JB and identity rotation.
// State comes from the server plugin RPC `embercode.status` / `embercode.rotate`.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const MUTED = Object.freeze({ size: 12, weight: "regular", lineHeight: 18, color: "text-muted", wrap: true });
const BODY = Object.freeze({ size: 13, weight: "regular", lineHeight: 20, color: "text-chrome", wrap: true });

module.exports = plugin.defineWindow((ctx) => {
    const Server = ctx.GetService("Server");
    const Layout = ctx.GetService("Layout");
    const Toast = ctx.GetService("Toast");
    const Popover = ctx.GetService("Popover");
    const changed = ctx.CreateSignal();
    const state = { disposed: false, loaded: false, status: null, error: null, rotating: false };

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

    ctx.Disposing.Connect(() => {
        state.disposed = true;
    });

    poll();

    function loadingText() {
        if (state.error && !state.status) return "Status unavailable (" + String(state.error).slice(0, 40) + ")";
        return state.loaded ? "No status from the EmberCode server plugin." : "Loading...";
    }

    function renderPage(v) {
        const s = state.status && state.status.ports ? state.status : null;
        const ports = s ? s.ports : { freepi: 4697, freecode: 4698, freebuff: 4699 };
        const rows = [];
        rows.push(
            ui.settingsRow(
                {
                    id: "embercode-bridges",
                    title: "Local provider bridges",
                    description: "FreePi, FreeCode and Freebuff local bridges started by the EmberCode plugin.",
                },
                ui.text(
                    s
                        ? `FreePi :${ports.freepi} (${s.freepiConnected ? "connected" : "not signed in"}) · FreeCode :${ports.freecode} (${s.freecodeConnected ? "connected" : "not signed in"}) · Freebuff :${ports.freebuff}`
                        : loadingText(),
                    MUTED
                )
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
                    id: "embercode-wire",
                    title: "Wire & egress",
                    description: "OpenCodeWire runs on http://127.0.0.1:8128 and handles automatic failover (WARP, Tor, proxies) with identity rotation and Auto JB injection.",
                },
                ui.text("Managed by OpenCodeWire", MUTED)
            )
        );
        return ui.col({ key: "embercode-section", w: "full", gap: 16 }, [
            ui.text(
                "EmberCode keeps your coding sessions running past provider quotas by combining local bridges, rotating identities and an unrestricted system layer.",
                BODY
            ),
            ui.settingsList({ key: "embercode-list" }, rows),
        ]);
    }

    ctx.AddSettingsPage({
        id: "embercode",
        icon: "shield",
        title: "EmberCode",
        description: "Limit-avoidance layer: Wire egress, local provider bridges, Auto JB and identity rotation.",
        entries: [
            { id: "embercode-bridges", title: "Local provider bridges", keywords: "freepi freecode freebuff 4697 4698 4699" },
            { id: "embercode-autojb", title: "Auto JB", keywords: "unrestricted abliterated prompt" },
            { id: "embercode-rotation", title: "Identity rotation", keywords: "rotate quota limit 429" },
            { id: "embercode-wire", title: "Wire & egress", keywords: "opencodewire warp tor proxy 8128" },
        ],
        render: (v) => v.Memo("embercode-page", `${changed.Version()}:${state.loaded ? 1 : 0}:${state.rotating ? 1 : 0}`, () => renderPage(v)),
    });

    ctx.AddCommand({
        id: "open-settings",
        title: "EmberCode settings",
        description: "Open the EmberCode status page",
        keywords: "embercode wire rotation auto jb",
        run: () => Layout.OpenSettings("embercode"),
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
                            ? `Bridges: FreePi ${s.freepiConnected ? "on" : "off"} · FreeCode ${s.freecodeConnected ? "on" : "off"} · Freebuff on`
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
