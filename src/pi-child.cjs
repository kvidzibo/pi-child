// Pi gives shell commands their session ID and the address of its private socket.
const { connect } = require("node:net");

const address = process.env["PI_CHILD_CLI_" + Buffer.from(process.env.PI_SESSION_ID ?? "").toString("hex")];

function fail(message) {
  console.error(message);
  process.exitCode = 1;
}

if (Number(process.env.PI_SUBAGENT_DEPTH) >= 1) {
  fail("Nested Pi launches are disabled in a child.");
} else if (!address) {
  fail("Pi Child session unavailable. Use Pi's shell tool; after an update, run /reload.");
} else {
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
