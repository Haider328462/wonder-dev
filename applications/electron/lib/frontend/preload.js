var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __commonJS = (cb, mod) => function __require() {
  try {
    return mod || (0, cb[__getOwnPropNames(cb)[0]])((mod = { exports: {} }).exports, mod), mod.exports;
  } catch (e) {
    throw mod = 0, e;
  }
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));

// ../../node_modules/@theia/electron/shared/electron/index.cjs
var require_electron = __commonJS({
  "../../node_modules/@theia/electron/shared/electron/index.cjs"(exports2, module2) {
    module2.exports = require("electron");
  }
});

// ../../node_modules/@theia/core/electron-shared/electron/index.cjs
var require_electron2 = __commonJS({
  "../../node_modules/@theia/core/electron-shared/electron/index.cjs"(exports2, module2) {
    module2.exports = require_electron();
  }
});

// ../../node_modules/@theia/core/lib/electron-browser/preload.js
var import_electron = __toESM(require_electron(), 1);

// ../../node_modules/@theia/core/lib/common/array-utils.js
var ArrayUtils;
(function(ArrayUtils2) {
  ArrayUtils2.TailImpl = {
    tail() {
      return this[this.length - 1];
    }
  };
  ArrayUtils2.HeadAndChildrenImpl = {
    head() {
      return this[0];
    },
    children() {
      return Object.assign(this.slice(1), ArrayUtils2.TailImpl);
    }
  };
  function asTail(array) {
    return Object.assign(array, ArrayUtils2.TailImpl);
  }
  ArrayUtils2.asTail = asTail;
  function asHeadAndTail(array) {
    return Object.assign(array, ArrayUtils2.HeadAndChildrenImpl, ArrayUtils2.TailImpl);
  }
  ArrayUtils2.asHeadAndTail = asHeadAndTail;
  let Sort;
  (function(Sort2) {
    Sort2[Sort2["LeftBeforeRight"] = -1] = "LeftBeforeRight";
    Sort2[Sort2["RightBeforeLeft"] = 1] = "RightBeforeLeft";
    Sort2[Sort2["Equal"] = 0] = "Equal";
  })(Sort = ArrayUtils2.Sort || (ArrayUtils2.Sort = {}));
  function binarySearch2(length, compareToKey) {
    let low = 0;
    let high = length - 1;
    while (low <= high) {
      const mid = (low + high) / 2 | 0;
      const comp = compareToKey(mid);
      if (comp < 0) {
        low = mid + 1;
      } else if (comp > 0) {
        high = mid - 1;
      } else {
        return mid;
      }
    }
    return -(low + 1);
  }
  ArrayUtils2.binarySearch2 = binarySearch2;
  function partition(array, filter) {
    const pass = [];
    const fail = [];
    array.forEach((e, idx, arr) => (filter(e, idx, arr) ? pass : fail).push(e));
    return [pass, fail];
  }
  ArrayUtils2.partition = partition;
  function coalesce(array) {
    return array.filter((e) => !!e);
  }
  ArrayUtils2.coalesce = coalesce;
  function groupBy(data, compare) {
    const result = [];
    let currentGroup = void 0;
    for (const element of data.slice(0).sort(compare)) {
      if (!currentGroup || compare(currentGroup[0], element) !== 0) {
        currentGroup = [element];
        result.push(currentGroup);
      } else {
        currentGroup.push(element);
      }
    }
    return result;
  }
  ArrayUtils2.groupBy = groupBy;
  function shallowEqual(left, right) {
    if (left.length !== right.length) {
      return false;
    }
    for (let i = 0; i < left.length; i++) {
      if (left[i] !== right[i]) {
        return false;
      }
    }
    return true;
  }
  ArrayUtils2.shallowEqual = shallowEqual;
  function startsWith(left, right) {
    if (right.length > left.length) {
      return false;
    }
    for (let i = 0; i < right.length; i++) {
      if (left[i] !== right[i]) {
        return false;
      }
    }
    return true;
  }
  ArrayUtils2.startsWith = startsWith;
  function equals(one, other, itemEquals = (a, b) => a === b) {
    if (one === other) {
      return true;
    }
    if (!one || !other) {
      return false;
    }
    if (one.length !== other.length) {
      return false;
    }
    for (let i = 0, len = one.length; i < len; i++) {
      if (!itemEquals(one[i], other[i])) {
        return false;
      }
    }
    return true;
  }
  ArrayUtils2.equals = equals;
  function findLast(array, predicate) {
    const idx = findLastIdx(array, predicate);
    if (idx === -1) {
      return void 0;
    }
    return array[idx];
  }
  ArrayUtils2.findLast = findLast;
  function findLastIdx(array, predicate, fromIndex = array.length - 1) {
    for (let i = fromIndex; i >= 0; i--) {
      const element = array[i];
      if (predicate(element)) {
        return i;
      }
    }
    return -1;
  }
  ArrayUtils2.findLastIdx = findLastIdx;
  function checkAdjacentItems(items, predicate) {
    for (let i = 0; i < items.length - 1; i++) {
      const a = items[i];
      const b = items[i + 1];
      if (!predicate(a, b)) {
        return false;
      }
    }
    return true;
  }
  ArrayUtils2.checkAdjacentItems = checkAdjacentItems;
})(ArrayUtils || (ArrayUtils = {}));

// ../../node_modules/@theia/core/lib/common/prioritizeable.js
var Prioritizeable;
(function(Prioritizeable2) {
  async function toPrioritizeable(rawValue, getPriority) {
    if (rawValue instanceof Array) {
      return Promise.all(rawValue.map((v) => toPrioritizeable(v, getPriority)));
    }
    const value = await rawValue;
    const priority = await getPriority(value);
    return { priority, value };
  }
  Prioritizeable2.toPrioritizeable = toPrioritizeable;
  function toPrioritizeableSync(rawValue, getPriority) {
    return rawValue.map((v) => ({
      value: v,
      priority: getPriority(v)
    }));
  }
  Prioritizeable2.toPrioritizeableSync = toPrioritizeableSync;
  function prioritizeAllSync(values, getPriority) {
    const prioritizeable = toPrioritizeableSync(values, getPriority);
    return prioritizeable.filter(isValid).sort(compare);
  }
  Prioritizeable2.prioritizeAllSync = prioritizeAllSync;
  async function prioritizeAll(values, getPriority) {
    const prioritizeable = await toPrioritizeable(values, getPriority);
    return prioritizeable.filter(isValid).sort(compare);
  }
  Prioritizeable2.prioritizeAll = prioritizeAll;
  function isValid(p) {
    return p.priority > 0;
  }
  Prioritizeable2.isValid = isValid;
  function compare(p, p2) {
    return p2.priority - p.priority;
  }
  Prioritizeable2.compare = compare;
})(Prioritizeable || (Prioritizeable = {}));

// ../../node_modules/@theia/core/lib/common/types.js
function isBoolean(value) {
  return value === true || value === false;
}
function isFunction(value) {
  return typeof value === "function";
}
function isObject(value) {
  return typeof value === "object" && value !== null;
}
var MapUtils;
(function(MapUtils2) {
  function addOrInsertWith(container, key, ...values) {
    const existing = container.get(key);
    if (existing) {
      existing.push(...values);
    } else {
      container.set(key, values);
    }
  }
  MapUtils2.addOrInsertWith = addOrInsertWith;
})(MapUtils || (MapUtils = {}));

// ../../node_modules/@theia/core/lib/common/cancellation.js
var shortcutEvent = Object.freeze(Object.assign(function(callback, context) {
  const handle = setTimeout(callback.bind(context), 0);
  return { dispose() {
    clearTimeout(handle);
  } };
}, {
  get maxListeners() {
    return 0;
  },
  set maxListeners(maxListeners) {
  }
}));
var CancellationToken;
(function(CancellationToken2) {
  CancellationToken2.None = Object.freeze({
    isCancellationRequested: false,
    // A getter, as `event.ts` imports this module: depending on which one is loaded first, `Event` is not initialized yet.
    get onCancellationRequested() {
      return Event.None;
    }
  });
  CancellationToken2.Cancelled = Object.freeze({
    isCancellationRequested: true,
    onCancellationRequested: shortcutEvent
  });
  function is(value) {
    return isObject(value) && (value === CancellationToken2.None || value === CancellationToken2.Cancelled || isBoolean(value.isCancellationRequested) && !!value.onCancellationRequested);
  }
  CancellationToken2.is = is;
})(CancellationToken || (CancellationToken = {}));

// ../../node_modules/@theia/core/lib/common/event.js
var Event;
(function(Event2) {
  const _disposable = { dispose() {
  } };
  function getMaxListeners(event) {
    const { maxListeners } = event;
    return typeof maxListeners === "number" ? maxListeners : 0;
  }
  Event2.getMaxListeners = getMaxListeners;
  function setMaxListeners(event, maxListeners) {
    if (typeof event.maxListeners === "number") {
      return event.maxListeners = maxListeners;
    }
    return maxListeners;
  }
  Event2.setMaxListeners = setMaxListeners;
  function addMaxListeners(event, add) {
    if (typeof event.maxListeners === "number") {
      return event.maxListeners += add;
    }
    return add;
  }
  Event2.addMaxListeners = addMaxListeners;
  Event2.None = Object.assign(function() {
    return _disposable;
  }, {
    get maxListeners() {
      return 0;
    },
    set maxListeners(maxListeners) {
    }
  });
  function once(event) {
    return (listener, thisArgs = void 0, disposables) => {
      let didFire = false;
      let result = void 0;
      result = event((e) => {
        if (didFire) {
          return;
        } else if (result) {
          result.dispose();
        } else {
          didFire = true;
        }
        return listener.call(thisArgs, e);
      }, void 0, disposables);
      if (didFire) {
        result.dispose();
      }
      return result;
    };
  }
  Event2.once = once;
  function toPromise(event) {
    return new Promise((resolve) => once(event)(resolve));
  }
  Event2.toPromise = toPromise;
  function filter(event, predicate) {
    return (listener, thisArg, disposables) => event((e) => predicate(e) && listener.call(thisArg, e), void 0, disposables);
  }
  Event2.filter = filter;
  function map(event, mapFunc) {
    return Object.assign((listener, thisArgs, disposables) => event((i) => listener.call(thisArgs, mapFunc(i)), void 0, disposables), {
      get maxListeners() {
        return 0;
      },
      set maxListeners(maxListeners) {
      }
    });
  }
  Event2.map = map;
  function any(...events) {
    return (listener, thisArgs = void 0, disposables) => new DisposableCollection(...events.map((event) => event((e) => listener.call(thisArgs, e), void 0, disposables)));
  }
  Event2.any = any;
})(Event || (Event = {}));
var CallbackList = class {
  constructor(errorHandling = "log") {
    this.errorHandling = errorHandling;
  }
  get length() {
    return this._callbacks && this._callbacks.length || 0;
  }
  add(callback, context = void 0, bucket) {
    if (!this._callbacks) {
      this._callbacks = [];
      this._contexts = [];
    }
    this._callbacks.push(callback);
    this._contexts.push(context);
    if (Array.isArray(bucket)) {
      bucket.push({ dispose: () => this.remove(callback, context) });
    }
  }
  remove(callback, context = void 0) {
    if (!this._callbacks) {
      return;
    }
    let foundCallbackWithDifferentContext = false;
    for (let i = 0; i < this._callbacks.length; i++) {
      if (this._callbacks[i] === callback) {
        if (this._contexts[i] === context) {
          this._callbacks.splice(i, 1);
          this._contexts.splice(i, 1);
          return;
        } else {
          foundCallbackWithDifferentContext = true;
        }
      }
    }
    if (foundCallbackWithDifferentContext) {
      throw new Error("When adding a listener with a context, you should remove it with the same context");
    }
  }
  [Symbol.iterator]() {
    if (!this._callbacks) {
      return [][Symbol.iterator]();
    }
    const callbacks = this._callbacks.slice(0);
    const contexts = this._contexts.slice(0);
    return callbacks.map((callback, i) => (...args) => callback.apply(contexts[i], args))[Symbol.iterator]();
  }
  invoke(...args) {
    const ret = [];
    const errors = [];
    for (const callback of this) {
      try {
        ret.push(callback(...args));
      } catch (e) {
        if (this.errorHandling === "propagate") {
          errors.push(e);
        } else if (typeof this.errorHandling === "function") {
          this.errorHandling(e);
        } else {
          console.error(e);
        }
      }
    }
    if (errors.length === 1) {
      throw errors[0];
    } else if (errors.length > 1) {
      throw new AggregateError(errors, "Multiple event listeners failed");
    }
    return ret;
  }
  isEmpty() {
    return !this._callbacks || this._callbacks.length === 0;
  }
  dispose() {
    this._callbacks = void 0;
    this._contexts = void 0;
  }
};
var Emitter = class _Emitter {
  static {
    this.LEAK_WARNING_THRESHHOLD = 175;
  }
  static {
    this._noop = function() {
    };
  }
  constructor(_options) {
    this._options = _options;
    this._disposed = false;
    this._leakWarnCountdown = 0;
  }
  /**
   * For the public to allow to subscribe
   * to events from this Emitter
   */
  get event() {
    if (!this._event) {
      this._event = Object.assign((listener, thisArgs, disposables) => {
        if (!this._callbacks) {
          this._callbacks = new CallbackList(this._options?.errorHandling);
        }
        if (this._options && this._options.onFirstListenerAdd && this._callbacks.isEmpty()) {
          this._options.onFirstListenerAdd(this);
        }
        this._callbacks.add(listener, thisArgs);
        const removeMaxListenersCheck = this.checkMaxListeners(Event.getMaxListeners(this._event));
        const result = {
          dispose: () => {
            if (removeMaxListenersCheck) {
              removeMaxListenersCheck();
            }
            result.dispose = _Emitter._noop;
            if (!this._disposed) {
              this._callbacks.remove(listener, thisArgs);
              result.dispose = _Emitter._noop;
              if (this._options && this._options.onLastListenerRemove && this._callbacks.isEmpty()) {
                this._options.onLastListenerRemove(this);
              }
            }
          }
        };
        if (DisposableGroup.canPush(disposables)) {
          disposables.push(result);
        } else if (DisposableGroup.canAdd(disposables)) {
          disposables.add(result);
        }
        return result;
      }, {
        maxListeners: _Emitter.LEAK_WARNING_THRESHHOLD
      });
    }
    return this._event;
  }
  checkMaxListeners(maxListeners) {
    if (maxListeners === 0 || !this._callbacks) {
      return void 0;
    }
    const listenerCount = this._callbacks.length;
    if (listenerCount <= maxListeners) {
      return void 0;
    }
    const popStack = this.pushLeakingStack();
    this._leakWarnCountdown -= 1;
    if (this._leakWarnCountdown <= 0) {
      this._leakWarnCountdown = maxListeners * 0.5;
      let topStack;
      let topCount = 0;
      this._leakingStacks.forEach((stackCount, stack) => {
        if (!topStack || topCount < stackCount) {
          topStack = stack;
          topCount = stackCount;
        }
      });
      console.warn(`Possible Emitter memory leak detected. ${listenerCount} listeners added. Use event.maxListeners to increase the limit (${maxListeners}). MOST frequent listener (${topCount}):`);
      console.warn(topStack);
    }
    return popStack;
  }
  pushLeakingStack() {
    if (!this._leakingStacks) {
      this._leakingStacks = /* @__PURE__ */ new Map();
    }
    const stack = new Error().stack.split("\n").slice(3).join("\n");
    const count = this._leakingStacks.get(stack) || 0;
    this._leakingStacks.set(stack, count + 1);
    return () => this.popLeakingStack(stack);
  }
  popLeakingStack(stack) {
    if (!this._leakingStacks) {
      return;
    }
    const count = this._leakingStacks.get(stack) || 0;
    this._leakingStacks.set(stack, count - 1);
  }
  /**
   * To be kept private to fire an event to
   * subscribers
   */
  fire(event) {
    if (this._callbacks) {
      return this._callbacks.invoke(event);
    }
  }
  /**
   * Process each listener one by one.
   * Return `false` to stop iterating over the listeners, `true` to continue.
   */
  async sequence(processor) {
    if (this._callbacks) {
      for (const listener of this._callbacks) {
        if (!await processor(listener)) {
          break;
        }
      }
    }
  }
  dispose() {
    if (this._leakingStacks) {
      this._leakingStacks.clear();
      this._leakingStacks = void 0;
    }
    if (this._callbacks) {
      this._callbacks.dispose();
      this._callbacks = void 0;
    }
    this._disposed = true;
  }
};
var WaitUntilEvent;
(function(WaitUntilEvent2) {
  async function fire(emitter, event, timeout, token = CancellationToken.None) {
    const waitables = [];
    const asyncEvent = Object.assign(event, {
      token,
      waitUntil: (thenable) => {
        if (Object.isFrozen(waitables)) {
          throw new Error("waitUntil cannot be called asynchronously.");
        }
        waitables.push(thenable);
      }
    });
    try {
      emitter.fire(asyncEvent);
      Object.freeze(waitables);
    } finally {
      delete asyncEvent["waitUntil"];
    }
    if (!waitables.length) {
      return;
    }
    if (timeout !== void 0) {
      await Promise.race([Promise.all(waitables), new Promise((resolve) => setTimeout(resolve, timeout))]);
    } else {
      await Promise.all(waitables);
    }
  }
  WaitUntilEvent2.fire = fire;
})(WaitUntilEvent || (WaitUntilEvent = {}));

// ../../node_modules/@theia/core/lib/common/disposable.js
var Disposable;
(function(Disposable2) {
  function is(arg) {
    return isObject(arg) && isFunction(arg.dispose);
  }
  Disposable2.is = is;
  function create(func) {
    return { dispose: func };
  }
  Disposable2.create = create;
})(Disposable || (Disposable = {}));
Object.defineProperty(Disposable, "NULL", {
  configurable: false,
  enumerable: true,
  get() {
    return { dispose: () => {
    } };
  }
});
var DisposableCollection = class {
  constructor(...toDispose) {
    this.disposables = [];
    this.onDisposeEmitter = new Emitter();
    this.disposingElements = false;
    toDispose.forEach((d) => this.push(d));
  }
  /**
   * This event is fired only once
   * on first dispose of not empty collection.
   */
  get onDispose() {
    return this.onDisposeEmitter.event;
  }
  checkDisposed() {
    if (this.disposed && !this.disposingElements) {
      this.onDisposeEmitter.fire(void 0);
      this.onDisposeEmitter.dispose();
    }
  }
  get disposed() {
    return this.disposables.length === 0;
  }
  dispose() {
    if (this.disposed || this.disposingElements) {
      return;
    }
    this.disposingElements = true;
    while (!this.disposed) {
      try {
        this.disposables.pop().dispose();
      } catch (e) {
        console.error(e);
      }
    }
    this.disposingElements = false;
    this.checkDisposed();
  }
  push(disposable) {
    const disposables = this.disposables;
    disposables.push(disposable);
    const originalDispose = disposable.dispose;
    const toRemove = Disposable.create(() => {
      const index = disposables.indexOf(disposable);
      if (index !== -1) {
        disposables.splice(index, 1);
      }
      this.checkDisposed();
    });
    disposable.dispose = () => {
      toRemove.dispose();
      disposable.dispose = originalDispose;
      originalDispose.call(disposable);
    };
    return toRemove;
  }
  pushAll(disposables) {
    return disposables.map((disposable) => this.push(disposable));
  }
};
var DisposableGroup;
(function(DisposableGroup2) {
  function canPush(candidate) {
    return Boolean(candidate && candidate.push);
  }
  DisposableGroup2.canPush = canPush;
  function canAdd(candidate) {
    return Boolean(candidate && candidate.add);
  }
  DisposableGroup2.canAdd = canAdd;
})(DisposableGroup || (DisposableGroup = {}));

// ../../node_modules/@theia/core/lib/electron-common/electron-api.js
var BACKEND_PORT_PARAM = "port";
var CHANNEL_WC_METADATA = "WebContentMetadata";
var CHANNEL_GET_BACKEND_PORT = "GetBackendPort";
var CHANNEL_SET_MENU = "SetMenu";
var CHANNEL_SET_MENU_BAR_VISIBLE = "SetMenuBarVisible";
var CHANNEL_SET_AUTO_HIDE_MENU_BAR = "SetAutoHideMenuBar";
var CHANNEL_INVOKE_MENU = "InvokeMenu";
var CHANNEL_OPEN_POPUP = "OpenPopup";
var CHANNEL_ON_CLOSE_POPUP = "OnClosePopup";
var CHANNEL_CLOSE_POPUP = "ClosePopup";
var CHANNEL_GET_SECURITY_TOKEN = "GetSecurityToken";
var CHANNEL_FOCUS_WINDOW = "FocusWindow";
var CHANNEL_SHOW_ITEM_IN_FOLDER = "ShowItemInFolder";
var CHANNEL_OPEN_WITH_SYSTEM_APP = "OpenWithSystemApp";
var CHANNEL_ATTACH_SECURITY_TOKEN = "AttachSecurityToken";
var CHANNEL_GET_TITLE_STYLE_AT_STARTUP = "GetTitleStyleAtStartup";
var CHANNEL_SET_TITLE_STYLE = "SetTitleStyle";
var CHANNEL_SET_BACKGROUND_COLOR = "SetBackgroundColor";
var CHANNEL_SET_THEME = "SetTheme";
var CHANNEL_CLOSE = "Close";
var CHANNEL_MINIMIZE = "Minimize";
var CHANNEL_MAXIMIZE = "Maximize";
var CHANNEL_IS_MAXIMIZED = "IsMaximized";
var CHANNEL_ABOUT_TO_CLOSE = "AboutToClose";
var CHANNEL_OPEN_URL = "OpenUrl";
var CHANNEL_UNMAXIMIZE = "UnMaximize";
var CHANNEL_ON_WINDOW_EVENT = "OnWindowEvent";
var CHANNEL_TOGGLE_DEVTOOLS = "ToggleDevtools";
var CHANNEL_OPEN_DEVTOOLS_FOR_WINDOW = "OpenDevtoolsForWindow";
var CHANNEL_GET_ZOOM_LEVEL = "GetZoomLevel";
var CHANNEL_SET_ZOOM_LEVEL = "SetZoomLevel";
var CHANNEL_IS_FULL_SCREENABLE = "IsFullScreenable";
var CHANNEL_IS_FULL_SCREEN = "IsFullScreen";
var CHANNEL_TOGGLE_FULL_SCREEN = "ToggleFullScreen";
var CHANNEL_REQUEST_SECONDARY_CLOSE = "RequestSecondaryClose";
var CHANNEL_ON_SECONDARY_WINDOW_EVENT = "OnSecondaryWindowEvent";
var CHANNEL_SUBSCRIBE_SECONDARY_WINDOW_EVENT = "SubscribeSecondaryWindowEvent";
var CHANNEL_REQUEST_CLOSE = "RequestClose";
var CHANNEL_REQUEST_RELOAD = "RequestReload";
var CHANNEL_RESTART = "Restart";
var CHANNEL_APP_STATE_CHANGED = "ApplicationStateChanged";
var CHANNEL_READ_CLIPBOARD = "ReadClipboard";
var CHANNEL_WRITE_CLIPBOARD = "WriteClipboard";
var CHANNEL_COPY_OR_CUT_SELECTION = "CopyOrCutSelection";
var CHANNEL_KEYBOARD_LAYOUT_CHANGED = "KeyboardLayoutChanged";
var CHANNEL_IPC_CONNECTION = "IpcConnection";
var CHANNEL_UPDATE_RECENT_WORKSPACES = "UpdateRecentWorkspaces";

// ../../node_modules/@theia/core/lib/electron-browser/preload.js
var import_electron2 = require("electron");
var commandHandlers = /* @__PURE__ */ new Map();
var nextHandlerId = 1;
var mainMenuId = 1;
var nextMenuId = mainMenuId + 1;
var openUrlHandler;
var subscribedSecondaryWindows = /* @__PURE__ */ new Set();
var backendPort;
function getBackendPort() {
  if (!backendPort) {
    backendPort = import_electron2.ipcRenderer.invoke(CHANNEL_GET_BACKEND_PORT);
    backendPort.catch(() => {
    });
  }
  return backendPort;
}
import_electron2.ipcRenderer.on(CHANNEL_OPEN_URL, async (event, url, replyChannel) => {
  if (openUrlHandler) {
    event.sender.send(replyChannel, await openUrlHandler(url));
  } else {
    event.sender.send(replyChannel, false);
  }
});
function convertMenu(menu, handlerMap) {
  if (!menu) {
    return void 0;
  }
  return menu.map((item) => {
    let handlerId = void 0;
    if (item.execute) {
      handlerId = nextHandlerId++;
      handlerMap.set(handlerId, item.execute);
    }
    return {
      id: item.id,
      submenu: convertMenu(item.submenu, handlerMap),
      accelerator: item.accelerator,
      label: item.label,
      handlerId,
      checked: item.checked,
      enabled: item.enabled,
      role: item.role,
      type: item.type,
      visible: item.visible
    };
  });
}
var api = {
  WindowMetadata: { webcontentId: "none" },
  setMenuBarVisible: (visible, windowName) => import_electron2.ipcRenderer.send(CHANNEL_SET_MENU_BAR_VISIBLE, visible, windowName),
  setAutoHideMenuBar: (enabled, windowName) => import_electron2.ipcRenderer.send(CHANNEL_SET_AUTO_HIDE_MENU_BAR, enabled, windowName),
  setMenu: (menu) => {
    commandHandlers.delete(mainMenuId);
    const handlers = /* @__PURE__ */ new Map();
    commandHandlers.set(mainMenuId, handlers);
    import_electron2.ipcRenderer.send(CHANNEL_SET_MENU, mainMenuId, convertMenu(menu, handlers));
  },
  getSecurityToken: () => import_electron2.ipcRenderer.sendSync(CHANNEL_GET_SECURITY_TOKEN),
  focusWindow: (name) => import_electron2.ipcRenderer.send(CHANNEL_FOCUS_WINDOW, name),
  showItemInFolder: (fsPath) => {
    import_electron2.ipcRenderer.send(CHANNEL_SHOW_ITEM_IN_FOLDER, fsPath);
  },
  getPathForFile: (file) => import_electron.webUtils.getPathForFile(file),
  openWithSystemApp: (location2) => {
    import_electron2.ipcRenderer.send(CHANNEL_OPEN_WITH_SYSTEM_APP, location2);
  },
  attachSecurityToken: (endpoint) => import_electron2.ipcRenderer.invoke(CHANNEL_ATTACH_SECURITY_TOKEN, endpoint),
  getBackendPort,
  popup: async function(menu, x, y, onClosed, windowName) {
    const menuId = nextMenuId++;
    const handlers = /* @__PURE__ */ new Map();
    commandHandlers.set(menuId, handlers);
    const handle = await import_electron2.ipcRenderer.invoke(CHANNEL_OPEN_POPUP, menuId, convertMenu(menu, handlers), x, y, windowName);
    const closeListener = () => {
      import_electron2.ipcRenderer.removeListener(CHANNEL_ON_CLOSE_POPUP, closeListener);
      commandHandlers.delete(menuId);
      onClosed();
    };
    import_electron2.ipcRenderer.on(CHANNEL_ON_CLOSE_POPUP, closeListener);
    return handle;
  },
  closePopup: function(handle) {
    import_electron2.ipcRenderer.send(CHANNEL_CLOSE_POPUP, handle);
  },
  getTitleBarStyleAtStartup: function() {
    return import_electron2.ipcRenderer.invoke(CHANNEL_GET_TITLE_STYLE_AT_STARTUP);
  },
  setTitleBarStyle: function(style) {
    import_electron2.ipcRenderer.send(CHANNEL_SET_TITLE_STYLE, style);
  },
  setBackgroundColor: function(backgroundColor) {
    import_electron2.ipcRenderer.send(CHANNEL_SET_BACKGROUND_COLOR, backgroundColor);
  },
  setTheme: function(theme) {
    import_electron2.ipcRenderer.send(CHANNEL_SET_THEME, theme);
  },
  minimize: function(windowName) {
    import_electron2.ipcRenderer.send(CHANNEL_MINIMIZE, windowName);
  },
  isMaximized: function(windowName) {
    return import_electron2.ipcRenderer.sendSync(CHANNEL_IS_MAXIMIZED, windowName);
  },
  maximize: function(windowName) {
    import_electron2.ipcRenderer.send(CHANNEL_MAXIMIZE, windowName);
  },
  unMaximize: function(windowName) {
    import_electron2.ipcRenderer.send(CHANNEL_UNMAXIMIZE, windowName);
  },
  close: function(windowName) {
    import_electron2.ipcRenderer.send(CHANNEL_CLOSE, windowName);
  },
  onAboutToClose(handler) {
    const h = (event, replyChannel) => {
      handler();
      event.sender.send(replyChannel);
    };
    import_electron2.ipcRenderer.on(CHANNEL_ABOUT_TO_CLOSE, h);
    return Disposable.create(() => import_electron2.ipcRenderer.off(CHANNEL_ABOUT_TO_CLOSE, h));
  },
  setOpenUrlHandler(handler) {
    openUrlHandler = handler;
  },
  onWindowEvent: function(event, handler) {
    const h = (_event, evt) => {
      if (event === evt) {
        handler();
      }
    };
    import_electron2.ipcRenderer.on(CHANNEL_ON_WINDOW_EVENT, h);
    return Disposable.create(() => import_electron2.ipcRenderer.off(CHANNEL_ON_WINDOW_EVENT, h));
  },
  onSecondaryWindowEvent: function(windowName, event, handler) {
    if (!subscribedSecondaryWindows.has(windowName)) {
      subscribedSecondaryWindows.add(windowName);
      import_electron2.ipcRenderer.send(CHANNEL_SUBSCRIBE_SECONDARY_WINDOW_EVENT, windowName);
    }
    const h = (_event, name, evt) => {
      if (name === windowName && event === evt) {
        handler();
      }
    };
    import_electron2.ipcRenderer.on(CHANNEL_ON_SECONDARY_WINDOW_EVENT, h);
    return Disposable.create(() => import_electron2.ipcRenderer.off(CHANNEL_ON_SECONDARY_WINDOW_EVENT, h));
  },
  setCloseRequestHandler: function(handler) {
    import_electron2.ipcRenderer.on(CHANNEL_REQUEST_CLOSE, async (event, stopReason, confirmChannel, cancelChannel) => {
      try {
        if (await handler(stopReason)) {
          event.sender.send(confirmChannel);
          return;
        }
        ;
      } catch (e) {
        console.warn("exception in close handler ", e);
      }
      event.sender.send(cancelChannel);
    });
  },
  setSecondaryWindowCloseRequestHandler(windowName, handler) {
    const listener = async (event, name, confirmChannel, cancelChannel) => {
      if (name === windowName) {
        try {
          if (await handler()) {
            event.sender.send(confirmChannel);
            import_electron2.ipcRenderer.removeListener(CHANNEL_REQUEST_SECONDARY_CLOSE, listener);
            return;
          }
          ;
        } catch (e) {
          console.warn("exception in close handler ", e);
        }
        event.sender.send(cancelChannel);
      }
    };
    import_electron2.ipcRenderer.on(CHANNEL_REQUEST_SECONDARY_CLOSE, listener);
  },
  toggleDevTools: function() {
    import_electron2.ipcRenderer.send(CHANNEL_TOGGLE_DEVTOOLS);
  },
  openDevToolsForWindow: function(windowName) {
    import_electron2.ipcRenderer.send(CHANNEL_OPEN_DEVTOOLS_FOR_WINDOW, windowName);
  },
  getZoomLevel: function() {
    return import_electron2.ipcRenderer.invoke(CHANNEL_GET_ZOOM_LEVEL);
  },
  setZoomLevel: function(desired, windowName) {
    import_electron2.ipcRenderer.send(CHANNEL_SET_ZOOM_LEVEL, desired, windowName);
  },
  isFullScreenable: function() {
    return import_electron2.ipcRenderer.sendSync(CHANNEL_IS_FULL_SCREENABLE);
  },
  isFullScreen: function() {
    return import_electron2.ipcRenderer.sendSync(CHANNEL_IS_FULL_SCREEN);
  },
  toggleFullScreen: function() {
    import_electron2.ipcRenderer.send(CHANNEL_TOGGLE_FULL_SCREEN);
  },
  requestReload: (newUrl) => import_electron2.ipcRenderer.send(CHANNEL_REQUEST_RELOAD, newUrl),
  restart: () => import_electron2.ipcRenderer.send(CHANNEL_RESTART),
  applicationStateChanged: (state) => {
    import_electron2.ipcRenderer.send(CHANNEL_APP_STATE_CHANGED, state);
  },
  readClipboard() {
    return import_electron2.ipcRenderer.invoke(CHANNEL_READ_CLIPBOARD);
  },
  writeClipboard(text) {
    import_electron2.ipcRenderer.send(CHANNEL_WRITE_CLIPBOARD, text);
  },
  copyOrCutSelection(command, windowName) {
    return import_electron2.ipcRenderer.invoke(CHANNEL_COPY_OR_CUT_SELECTION, command, windowName);
  },
  onKeyboardLayoutChanged(handler) {
    return createDisposableListener(CHANNEL_KEYBOARD_LAYOUT_CHANGED, (event, layout) => {
      handler(layout);
    });
  },
  onData: (handler) => createDisposableListener(CHANNEL_IPC_CONNECTION, (event, data) => {
    handler(data);
  }),
  sendData: (data) => {
    import_electron2.ipcRenderer.send(CHANNEL_IPC_CONNECTION, data);
  },
  useNativeElements: !("THEIA_ELECTRON_DISABLE_NATIVE_ELEMENTS" in process.env && process.env.THEIA_ELECTRON_DISABLE_NATIVE_ELEMENTS === "1"),
  updateRecentWorkspaces: (workspaceUris, categoryName) => {
    import_electron2.ipcRenderer.send(CHANNEL_UPDATE_RECENT_WORKSPACES, workspaceUris, categoryName);
  }
};
function createDisposableListener(channel, handler) {
  import_electron2.ipcRenderer.on(channel, handler);
  return Disposable.create(() => import_electron2.ipcRenderer.off(channel, handler));
}
function preload() {
  console.log("exposing theia core electron api");
  import_electron2.ipcRenderer.on(CHANNEL_INVOKE_MENU, (_, menuId, handlerId) => {
    const map = commandHandlers.get(menuId);
    if (map) {
      const handler = map.get(handlerId);
      if (handler) {
        handler();
      }
    }
  });
  api.WindowMetadata = import_electron2.ipcRenderer.sendSync(CHANNEL_WC_METADATA);
  if (!new URLSearchParams(location.search).get(BACKEND_PORT_PARAM) && !window.opener) {
    getBackendPort();
  }
  import_electron2.contextBridge.exposeInMainWorld("electronTheiaCore", api);
}

// ../../node_modules/@theia/filesystem/lib/electron-common/electron-api.js
var CHANNEL_SHOW_OPEN = "ShowOpenDialog";
var CHANNEL_SHOW_SAVE = "ShowSaveDialog";

// ../../node_modules/@theia/filesystem/lib/electron-browser/preload.js
var import_electron3 = __toESM(require_electron2(), 1);
var api2 = {
  showOpenDialog: (options) => import_electron3.ipcRenderer.invoke(CHANNEL_SHOW_OPEN, options),
  showSaveDialog: (options) => import_electron3.ipcRenderer.invoke(CHANNEL_SHOW_SAVE, options)
};
function preload2() {
  console.log("exposing theia filesystem electron api");
  import_electron3.contextBridge.exposeInMainWorld("electronTheiaFilesystem", api2);
}

// src-gen/frontend/preload.js
preload();
preload2();
//# sourceMappingURL=preload.js.map
