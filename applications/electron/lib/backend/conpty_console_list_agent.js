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

// ../../node_modules/node-pty/lib/utils.js
var require_utils = __commonJS({
  "../../node_modules/node-pty/lib/utils.js"(exports) {
    var __nativePtyRequire = __require;
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.loadNativeModule = exports.assign = void 0;
    function assign(target) {
      var sources = [];
      for (var _i = 1; _i < arguments.length; _i++) {
        sources[_i - 1] = arguments[_i];
      }
      sources.forEach(function(source) {
        return Object.keys(source).forEach(function(key) {
          return target[key] = source[key];
        });
      });
      return target;
    }
    __name(assign, "assign");
    exports.assign = assign;
    function loadNativeModule(name) {
      var dirs = ["build/Release", "build/Debug", "prebuilds/" + process.platform + "-" + process.arch];
      var relative = ["..", "."];
      var lastError;
      for (var _i = 0, dirs_1 = dirs; _i < dirs_1.length; _i++) {
        var d = dirs_1[_i];
        for (var _a = 0, relative_1 = relative; _a < relative_1.length; _a++) {
          var r = relative_1[_a];
          var dir = r + "/" + d;
          try {
            return { dir, module: __nativePtyRequire(dir + "/" + name + ".node") };
          } catch (e) {
            lastError = e;
          }
        }
      }
      throw new Error("Failed to load native module: " + name + ".node, checked: " + dirs.join(", ") + ": " + lastError);
    }
    __name(loadNativeModule, "loadNativeModule");
    exports.loadNativeModule = loadNativeModule;
  }
});

// ../../node_modules/node-pty/lib/conpty_console_list_agent.js
var require_conpty_console_list_agent = __commonJS({
  "../../node_modules/node-pty/lib/conpty_console_list_agent.js"(exports) {
    Object.defineProperty(exports, "__esModule", { value: true });
    var utils_1 = require_utils();
    var getConsoleProcessList = utils_1.loadNativeModule("conpty_console_list").module.getConsoleProcessList;
    var shellPid = parseInt(process.argv[2], 10);
    var consoleProcessList = [];
    if (shellPid > 0) {
      try {
        consoleProcessList = getConsoleProcessList(shellPid);
      } catch (_a) {
        consoleProcessList = [];
      }
    }
    process.send({ consoleProcessList });
    process.exit(0);
  }
});
export default require_conpty_console_list_agent();
//# sourceMappingURL=conpty_console_list_agent.js.map
