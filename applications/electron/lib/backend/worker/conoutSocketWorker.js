import { createRequire as __theiaCreateRequire } from 'node:module'; import { fileURLToPath as __theiaFileURLToPath } from 'node:url'; import { dirname as __theiaDirname } from 'node:path'; const require = __theiaCreateRequire(import.meta.url); const __filename = __theiaFileURLToPath(import.meta.url); const __dirname = __theiaDirname(__filename);
var __defProp = Object.defineProperty;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });
var __require = /* @__PURE__ */ ((x) => typeof require !== "undefined" ? require : typeof Proxy !== "undefined" ? new Proxy(x, {
  get: (a, b) => (typeof require !== "undefined" ? require : a)[b]
}) : x)(function(x) {
  if (typeof require !== "undefined") return require.apply(this, arguments);
  throw Error('Dynamic require of "' + x + '" is not supported');
});
var __commonJS = (cb, mod) => function __require2() {
  try {
    return mod || (0, cb[__getOwnPropNames(cb)[0]])((mod = { exports: {} }).exports, mod), mod.exports;
  } catch (e) {
    throw mod = 0, e;
  }
};

// ../../node_modules/node-pty/lib/shared/conout.js
var require_conout = __commonJS({
  "../../node_modules/node-pty/lib/shared/conout.js"(exports) {
    "use strict";
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.getWorkerPipeName = void 0;
    function getWorkerPipeName(conoutPipeName) {
      return conoutPipeName + "-worker";
    }
    __name(getWorkerPipeName, "getWorkerPipeName");
    exports.getWorkerPipeName = getWorkerPipeName;
  }
});

// ../../node_modules/node-pty/lib/worker/conoutSocketWorker.js
var require_conoutSocketWorker = __commonJS({
  "../../node_modules/node-pty/lib/worker/conoutSocketWorker.js"(exports) {
    Object.defineProperty(exports, "__esModule", { value: true });
    var worker_threads_1 = __require("worker_threads");
    var net_1 = __require("net");
    var conout_1 = require_conout();
    var conoutPipeName = worker_threads_1.workerData.conoutPipeName;
    var conoutSocket = new net_1.Socket();
    conoutSocket.setEncoding("utf8");
    conoutSocket.connect(conoutPipeName, function() {
      var server = net_1.createServer(function(workerSocket) {
        conoutSocket.pipe(workerSocket);
      });
      server.listen(conout_1.getWorkerPipeName(conoutPipeName));
      if (!worker_threads_1.parentPort) {
        throw new Error("worker_threads parentPort is null");
      }
      worker_threads_1.parentPort.postMessage(
        1
        /* READY */
      );
    });
  }
});
export default require_conoutSocketWorker();
//# sourceMappingURL=conoutSocketWorker.js.map
