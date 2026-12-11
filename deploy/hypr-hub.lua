hl.bind("SUPER + H", hl.dsp.exec_cmd("caelestia toggle hub"))

hl.window_rule({
    match = {
        class = "^chrome-localhost__desk-.*$",
        initial_title = "^localhost_/desk$",
    },
    workspace = "special:hub silent",
    -- Owner, 2026-12-03: Super+H shows Hub full screen, over the bar.
    fullscreen = true,
})
