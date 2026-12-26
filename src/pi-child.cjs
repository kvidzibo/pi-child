// Copied into the owning session's private directory. No install or PATH changes.
const { basename, join } = require("node:path");
const { connect } = require("node:net");

function fail(message) {
  console.error(message);
  process.exitCode = 1;
}

if (Number(process.env.PI_SUBAGENT_DEPTH) >= 1) {
  fail("Nested Pi launches are disabled in a child.");
} else {
  const address = process.platform === "win32" ? "\\\\.\\pipe\\" + basename(__dirname) : join(__dirname, "ipc");
  const socket = connect(address, () => socket.write(JSON.stringify(process.argv.slice(2)) + "\n"));
  let response = "";
  socket.setEncoding("utf8");
  socket.on("data", chunk => { response += chunk; });
  socket.on("error", () => fail("Pi Child session unavailable."));
  socket.on("end", () => {
    if (response.startsWith("+")) console.log(response.slice(1));
    else fail(response.slice(1) || "Pi Child session closed.");
  });
}
