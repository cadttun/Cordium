/**
 * @file packages/kernel/src/service-handle.mjs
 * @description 服务句柄与契约形状的纯函数（不读宿主状态）：句柄 Proxy、可选不可用错误、终态判定、`methods` 校验。
 *
 * ★ 从 host.mjs 原样搬出，零行为变化。**内部实现，不经 index / internal 导出。**
 *   失效判定本身（`check` 闭包）仍在宿主里 —— 它要读插件表与代次，那是宿主的私有状态。
 */

import { LifecycleState } from './types.mjs';
import { summarizeCause } from './host-util.mjs';
import { CordiumError, ErrorCode } from './errors.mjs';

/**
 * 构造「可选依赖不可用」的稳定错误。
 *
 * 两种情形共用同一个错误码：
 *   ① 提供者插件根本没安装；
 *   ② 装了，但版本不满足调用方声明的可选范围。
 * 调用方只需判断 code === 'optional_unavailable' 即可决定是否降级。
 */
export function optionalUnavailable(serviceName, reason) {
  return new CordiumError(ErrorCode.OPTIONAL_UNAVAILABLE, `Optional service '${serviceName}' is unavailable: ${reason}`);
}

/**
 * 插件是否已处于【终态】（停用完成 / 激活失败）。
 *
 * 句柄过期判定只拒绝终态：ACTIVATING / ACTIVE / STOPPING 都视为仍可用 ——
 * 否则「插件在 activate() 里取用自己的服务」与「停用过程中的清理调用」都会被误拦。
 */
export function isTerminated(state) {
  return state === LifecycleState.DISABLED || state === LifecycleState.FAILED;
}

/**
 * ★★ 插件记录是否处于「存活」态（可调用、可被级联停用、算作活着的依赖方）。
 *
 * ★ 为什么抽出来：这个判定此前以 `state === ACTIVE || state === ACTIVATING` 的形状
 *   **散落在 5 处**（调用方鉴权 / 派发鉴权 / 级联停用 / 停用时的依赖方扫描 / action 注册）。
 *   按需激活引入第三种存活态（`ready`）后，逐处修改必然漏 —— 而漏的表现是
 *   **某一处不认 `ready` 的插件**（例如级联停用找不到它，于是留下一个依赖已下线的活插件）。
 *   ⇒ 一处判定，五处共用。
 *
 * ⚠️ `TERMINATED`（`disabled` / `failed`）与「等待触发」（`discovered`）都不是存活态：
 *   前者是终态；后者还没跑过依赖检查，不算「活着」。
 *
 * @param {string | undefined} state
 * @returns {boolean}
 */
export function isLiveState(state) {
  return state === LifecycleState.ACTIVE
    || state === LifecycleState.ACTIVATING
    || state === LifecycleState.READY;
}

/**
 * ★ 该插件是否**已跑完** `activate()`（即它的能力都已登记、可被别人取用）。
 *
 * ⚠️ 与 `isLiveState` 的差别是刻意的，不是笔误：
 *   `ready` 的插件算「活着」（要能级联停它、要能被当作依赖方看待），
 *   但它的 `activate()` **还没跑**，所以任何「依赖必须已就绪」的判定**不得**接受 `ready` ——
 *   否则一个 `ready` 的提供者会被当成已上线，消费者取服务时才炸。
 *   （服务取用侧的 `#resolveProvider` 本就按「注册表里有没有实现」判，天然正确；这里管的是状态判定。）
 *
 * @param {string | undefined} state
 * @returns {boolean}
 */
export function hasRunActivate(state) {
  return state === LifecycleState.ACTIVE || state === LifecycleState.ACTIVATING;
}

/**
 * 把服务实现包一层薄壳：每次方法调用先跑一次失效检查，再以【原对象】为 this 调用。
 *
 * ★ 为什么 this 必须绑定原对象：
 *   Proxy 的 get 陷阱触发时，方法调用里的 this 会指向 Proxy 而不是原对象 ——
 *   私有字段（#x）与内置槽（Map / Set 等）都会因此访问失败并直接抛错。
 *   所以取值用 target[prop]、调用用 value.apply(target, args)，
 *   【不要】用 Reflect.get(target, prop, receiver)。
 *
 * ★ Proxy 不变量的硬约束：
 *   若某属性是「自有 + 不可写 + 不可配置」（被 Object.freeze 过就是这样），
 *   get 陷阱【必须返回与原属性完全相同的值】，否则引擎抛 TypeError。
 *   ⇒ 这类属性退化为直接返回原方法，代价是它不做生命周期检查。
 *   当前项目所有服务实现都是普通对象字面量，未冻结。
 *
 * ★ 口径：读取侧只包装方法调用入口（非函数属性原样返回）；写入侧一律拒绝（句柄只读）。
 *   `getInternalService` 返回的是裸实现（宿主装配路径，刻意不包），不受这两条约束。
 *
 * ★ 失败口径：实现的方法抛出的任意值（同步抛出或返回的 Promise 拒绝）⇒
 *   CordiumError(service_failed, { pluginId: 提供者, cause: 原值 })。此前原样透传：抛字符串 / undefined 时
 *   消费者拿不到码、归属与栈。句柄自身的判定（service_unavailable / invalid_implementation）不包。
 *   只认原生 Promise 的拒绝；自制 thenable 原样返回（不替它调 then —— 那可能有副作用）。
 *
 * @param {string} serviceName
 * @param {any} impl
 * @param {() => (string | null)} check 返回 null 表示有效，否则返回失效原因
 * @param {string} providerId 失败信封的归属
 */
export function wrapServiceHandle(serviceName, impl, check, providerId) {
  if (impl === null || (typeof impl !== 'object' && typeof impl !== 'function')) {
    // 原始值没有方法可包，也没有生命周期可言
    return impl;
  }
  /**
   * 包装函数缓存：**每个句柄一份**（不是全局）。
   *
   * ★ 为什么必须按句柄：同一个实现对象可能被多个句柄包着 —— 例如同一个服务被
   *   两个消费者各取一次，或消费者处于不同作用域。它们的 `check` 闭包**各不相同**
   *   （各自捕获自己的 providerId / epoch / slotKey / callerPluginId）。
   *   若把缓存做成模块级 WeakMap（按 target 共享），**先建的那个 check 会串给所有人** ——
   *   于是 B 的句柄按 A 的调用方身份判失效，且**不会有任何报错**。
   *   ⇒ 缓存随 Proxy 一起被回收，天然按句柄隔离。
   */
  const wrappedCache = new Map();

  // 自有属性是否「不可写且不可配置」—— 若是，Proxy 不变量要求原样返回其值（被 Object.freeze 过就是这样）。
  const isFrozenOwn = (target, prop) => {
    const d = Object.getOwnPropertyDescriptor(target, prop);
    return !!d && d.writable === false && d.configurable === false;
  };

  // 取（或建）某方法的包装函数。★ 迟绑定读 target[prop]，不捕获此刻的值 ——
  //   否则实现方后续替换方法时，句柄会一直调用【旧】方法，且无任何提示。
  const wrappedFor = (target, prop) => {
    let wrapped = wrappedCache.get(prop);
    if (!wrapped) {
      wrapped = (...args) => {
        const reason = check();
        if (reason) {
          throw new CordiumError(ErrorCode.SERVICE_UNAVAILABLE, `Service '${serviceName}' is unavailable: ${reason}`);
        }
        // ★ 迟绑定读到的已不是函数（getter 变脸 / 实现方自己删了方法）⇒ 带码失败，
        //   而不是让消费者拿到一条不带 code、不指向提供者的引擎级 TypeError。
        const current = target[prop];
        if (typeof current !== 'function') {
          throw new CordiumError(ErrorCode.INVALID_IMPLEMENTATION,
            `Service '${serviceName}': method '${String(prop)}' is no longer a function on the provider's implementation`);
        }
        const failed = err => new CordiumError(ErrorCode.SERVICE_FAILED,
          `Service '${serviceName}' method '${String(prop)}' (provider '${providerId}') failed: ${summarizeCause(err)}`,
          { cause: err, pluginId: providerId });
        let result;
        try {
          result = current.apply(target, args);
        } catch (err) {
          throw failed(err);
        }
        if (result instanceof Promise) return result.then(undefined, err => { throw failed(err); });
        return result;
      };
      wrappedCache.set(prop, wrapped);
    }
    return wrapped;
  };

  /**
   * 访问器属性 = 提供者的**代码**（读它就执行 getter），与「方法调用」同档 ⇒ 读前必须过门。
   *
   * ★ 修的是：`const value = target[prop]` 会**直接执行 getter**，且返回值常非函数
   *   ⇒ 原样返回、**不过门** ⇒ 句柄失效后读访问器属性照跑
   *   （实测：`Object.getOwnPropertyDescriptor(handle,'acc').get.call(h)` → `'ACC'`）。
   *   本仓常态是普通对象字面量（数据属性），访问器属边角 —— 但边角也是提供者代码，不能漏门。
   *   ⚠️ 数据属性是**惰性值**（读它不执行任何提供者代码）⇒ 仍原样返回，本改动不影响。
   */
  const assertAvailable = () => {
    const reason = check();
    if (reason) {
      throw new CordiumError(ErrorCode.SERVICE_UNAVAILABLE, `Service '${serviceName}' is unavailable: ${reason}`);
    }
  };

  const serviceFailed = (what, err) => new CordiumError(ErrorCode.SERVICE_FAILED,
    `Service '${serviceName}' ${what} (provider '${providerId}') failed: ${summarizeCause(err)}`,
    { cause: err, pluginId: providerId });

  /** 把描述符里的 get 包一层（过门后再以【原对象】为 this 调用，异常统一套信封）。`undefined` 原样返回。 */
  const gatedAccessor = (target, fn, prop) => {
    if (typeof fn !== 'function') return fn;
    return function (...args) {
      assertAvailable();
      try {
        return fn.apply(target, args);
      } catch (err) {
        throw serviceFailed(`getter '${String(prop)}'`, err);
      }
    };
  };

  return new Proxy(impl, {
    apply(target, thisArg, args) {
      assertAvailable();
      const failed = err => serviceFailed('call', err);
      let result;
      try {
        result = Reflect.apply(target, thisArg, args);
      } catch (err) {
        throw failed(err);
      }
      if (result instanceof Promise) return result.then(undefined, err => { throw failed(err); });
      return result;
    },
    construct(target, args, newTarget) {
      assertAvailable();
      try {
        return Reflect.construct(target, args, newTarget);
      } catch (err) {
        throw serviceFailed('constructor', err);
      }
    },
    get(target, prop) {
      if (isAccessor(target, prop)) assertAvailable();
      let value;
      try {
        value = target[prop];
      } catch (err) {
        throw serviceFailed(`getter '${String(prop)}'`, err);
      }
      if (typeof value !== 'function') return value;
      // 不变量：自有 + 不可写 + 不可配置的属性必须原样返回，不能替换成包装函数
      if (isFrozenOwn(target, prop)) return value;
      return wrappedFor(target, prop);
    },
    /**
     * ★ 补 getOwnPropertyDescriptor 陷阱 —— 此前只拦 get / set / delete / define / setPrototypeOf / preventExtensions，
     *   于是 `Object.getOwnPropertyDescriptor(handle, 'm').value` 拿到**未包装的裸方法**，绕过每次调用前的生命周期门（实测复现：
     *   provider 已失效仍照跑）。`Object.keys` / `Object.entries` / 展开描述符等也经它读 value。
     * ★ 不变量（MDN · handler.getOwnPropertyDescriptor）：target 属性 non-configurable 时必须原样返回
     *   （数据属性还要 non-writable）；否则 `value` / `get` / `set` 可替换。此处与 get 陷阱同一条件、返回**同一个**包装函数
     *   （缓存复用 ⇒ `handle.m === Object.getOwnPropertyDescriptor(handle,'m').value`）。
     * ★ 访问器属性：`desc.get` 过门且异常套信封，`desc.set` 统一拒绝写入以守住句柄只读契约。
     * ⚠️ 残留：`Object.getPrototypeOf(handle).method` 对**类实例**实现仍是裸方法 ——
     *   拦它要换掉原型、会破 `instanceof` 与不变量；普通对象字面量实现（本仓常态）不受影响。
     */
    getOwnPropertyDescriptor(target, prop) {
      const desc = Reflect.getOwnPropertyDescriptor(target, prop);
      if (!desc) return desc;
      // 数据属性且值是函数 ⇒ value 换成包装后的
      if ('value' in desc && typeof desc.value === 'function' && !isFrozenOwn(target, prop)) {
        return { ...desc, value: wrappedFor(target, prop) };
      }
      // ★ 访问器属性 ⇒ get 过门、set 只读（不变量：仅 configurable 可换，non-configurable 必须原样）
      if (('get' in desc || 'set' in desc) && desc.configurable !== false) {
        return {
          ...desc,
          get: gatedAccessor(target, desc.get, prop),
          set: typeof desc.set === 'function' ? () => readOnly(serviceName, `assign '${String(prop)}'`) : desc.set
        };
      }
      return desc;
    },
    // ★ 句柄只读。此前只有 get 陷阱 ⇒ 写 / 删 / 定义直落共享的实现对象，
    //   一个消费者 `handle.ping = …` 就替所有消费者（含 getInternalService）换掉了方法。
    //   陷阱直接抛错（不返回 false）：返回 false 在严格模式下是不带 code 的 TypeError，
    //   而抛错不受 Proxy 不变量约束。
    set: (_, prop) => readOnly(serviceName, `assign '${String(prop)}'`),
    deleteProperty: (_, prop) => readOnly(serviceName, `delete '${String(prop)}'`),
    defineProperty: (_, prop) => readOnly(serviceName, `define '${String(prop)}'`),
    setPrototypeOf: () => readOnly(serviceName, 'replace the prototype'),
    preventExtensions: () => readOnly(serviceName, 'freeze / seal / preventExtensions')
  });
}

/**
 * 句柄的写入侧一律拒绝（见 Proxy 各陷阱的说明）。
 *
 * ★ 它总是抛错、从不返回 —— 标注 `never` 既如实描述实现，也让 Proxy 的
 *   `set` / `deleteProperty` / `defineProperty` / `setPrototypeOf` / `preventExtensions`
 *   陷阱（类型上要求返回 boolean）能直接复用它。
 * @returns {never}
 */
function readOnly(serviceName, what) {
  throw new CordiumError(ErrorCode.ACCESS_DENIED,
    `Service '${serviceName}': handles are read-only — consumers cannot ${what} on the provider's implementation`);
}

/**
 * 契约 `methods` 字段的声明期校验。
 * 未写 ⇒ null（不查形状）；写了就必须是「非空、不重复的字符串数组」，否则 invalid_contract。
 * ★ 不 trim、不去重后放行：方法名是精确匹配的键，`' chat'` 与 `'chat'` 是两个名字 ——
 *   静默修正会让契约表写的和实际查的不是同一个东西。
 * @returns {readonly string[] | null}
 */
export function normalizeContractMethods(serviceName, methods) {
  if (methods === undefined || methods === null) return null;
  const bad = detail => new CordiumError(ErrorCode.INVALID_CONTRACT,
    `Service Violation: contract '${serviceName}' declares invalid methods — ${detail}`);
  if (!Array.isArray(methods)) throw bad(`expected an array of method names, got ${typeof methods}`);
  const seen = new Set();
  for (const name of methods) {
    if (typeof name !== 'string' || !name) throw bad(`entries must be non-empty strings, got ${JSON.stringify(name)}`);
    if (seen.has(name)) throw bad(`duplicate method '${name}'`);
    seen.add(name);
  }
  return Object.freeze([...methods]);
}

/**
 * 实现缺了契约里的哪些方法 —— 一次列全，不是撞到第一个就停。
 * ★ 用 `impl[name]`（含原型链）而非自有属性：类实例的方法在原型上，按自有属性查会误拒。
 *   与服务句柄 Proxy 的 `target[prop]` 读取口径一致。
 * ★ 声明过的方法若是【访问器】（getter）也算缺失 —— 注册时读一次拿到函数，
 *   之后每次读都可能变脸；而 getInternalService 交出的是裸实现，没有句柄那层兜底。
 *   找不到描述符（Proxy 实现、只有 get 陷阱）按数据属性处理，只看 typeof。
 */
export function missingMethods(impl, methods) {
  if (impl === null || (typeof impl !== 'object' && typeof impl !== 'function')) return [...methods];
  return methods.filter(name => isAccessor(impl, name) || typeof impl[name] !== 'function');
}

/** 沿原型链找到 `name` 的第一个描述符；是 get / set 访问器即 true */
function isAccessor(obj, name) {
  for (let o = obj; o !== null; o = Object.getPrototypeOf(o)) {
    const desc = Object.getOwnPropertyDescriptor(o, name);
    if (desc) return 'get' in desc || 'set' in desc;
  }
  return false;
}
