// CommonJS entry point.
//
// Phusion Passenger (the version bundled with this hosting environment)
// loads the "PassengerStartupFile" using Node's require(), and require()
// cannot load an ES Module (Node throws ERR_REQUIRE_ESM). The actual
// application (server.mjs) is written as an ES module (it uses top-level
// await), so this tiny CommonJS shim loads it via the dynamic import()
// function instead, which works fine from a CommonJS file.
import('./server.mjs').catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
