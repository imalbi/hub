# Health (server)

- The health query uses protectedProcedure and reports `ok`, `role`, `uptime`, `freeDiskBytes`, and optional `battery` (`level`, `temperatureC`) from `termux-battery-status` (fixed argv, 3 s timeout, omitted when absent). Keep desktop actions and full config details out of this response.
