import { createRequire as __theiaCreateRequire } from 'node:module'; import { fileURLToPath as __theiaFileURLToPath } from 'node:url'; import { dirname as __theiaDirname } from 'node:path'; const require = __theiaCreateRequire(import.meta.url); const __filename = __theiaFileURLToPath(import.meta.url); const __dirname = __theiaDirname(__filename);

// ../../node_modules/@theia/dev-container/lib/dev-container-server/dev-container-server.js
import { createConnection } from "net";
import { stdin, argv, stdout } from "process";
var backendPort = void 0;
argv.slice(2).forEach((arg) => {
  if (arg.startsWith("-target-port")) {
    backendPort = parseInt(arg.split("=")[1]);
  }
});
if (!backendPort) {
  throw new Error("please start with -target-port={port number}");
}
if (stdin.isTTY) {
  stdin.setRawMode(true);
}
var connection = createConnection(backendPort, "0.0.0.0");
connection.pipe(stdout);
stdin.pipe(connection);
connection.on("error", (error) => {
  console.error("connection error", error);
});
connection.on("close", () => {
  console.log("connection closed");
  process.exit(0);
});
setInterval(() => {
}, 1 << 30);
//# sourceMappingURL=dev-container-server.js.map
