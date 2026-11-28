import fengari from 'fengari';

const { lua, lauxlib, lualib, to_luastring, to_jsstring } = fengari;

/**
 * In-memory Redis test double with real Lua 5.3 execution via fengari.
 * Executes the exact Redis Lua scripts from src/redis/luaScripts.js atomically.
 */
export class InMemoryRedis {
  constructor() {
    this.strings = new Map();
    this.hashes = new Map();
    this.sets = new Map();
    this.lists = new Map();
    this.expiries = new Map();
  }

  _purgeIfExpired(key) {
    const exp = this.expiries.get(key);
    if (exp && Date.now() >= exp) {
      this._deleteKey(key);
    }
  }

  _deleteKey(key) {
    this.strings.delete(key);
    this.hashes.delete(key);
    this.sets.delete(key);
    this.lists.delete(key);
    this.expiries.delete(key);
  }

  async ping() {
    return 'PONG';
  }

  async del(...keys) {
    let count = 0;
    for (const k of keys) {
      this._purgeIfExpired(k);
      const existed =
        this.strings.has(k) ||
        this.hashes.has(k) ||
        this.sets.has(k) ||
        this.lists.has(k);
      if (existed) count += 1;
      this._deleteKey(k);
    }
    return count;
  }

  async exists(...keys) {
    let count = 0;
    for (const k of keys) {
      this._purgeIfExpired(k);
      if (
        this.strings.has(k) ||
        this.hashes.has(k) ||
        this.sets.has(k) ||
        this.lists.has(k)
      ) {
        count += 1;
      }
    }
    return count;
  }

  async expire(key, seconds) {
    this._purgeIfExpired(key);
    const exists = await this.exists(key);
    if (!exists) return 0;
    this.expiries.set(key, Date.now() + Number(seconds) * 1000);
    return 1;
  }

  async set(key, value, ...args) {
    this._deleteKey(key);
    this.strings.set(key, String(value));
    for (let i = 0; i < args.length; i += 1) {
      if (String(args[i]).toUpperCase() === 'EX' && args[i + 1] !== undefined) {
        this.expiries.set(key, Date.now() + Number(args[i + 1]) * 1000);
        i += 1;
      }
    }
    return 'OK';
  }

  async get(key) {
    this._purgeIfExpired(key);
    return this.strings.has(key) ? this.strings.get(key) : null;
  }

  async hset(key, ...pairs) {
    this._purgeIfExpired(key);
    let h = this.hashes.get(key);
    if (!h) {
      h = new Map();
      this.hashes.set(key, h);
    }
    let added = 0;
    for (let i = 0; i < pairs.length; i += 2) {
      const f = String(pairs[i]);
      const v = String(pairs[i + 1]);
      if (!h.has(f)) added += 1;
      h.set(f, v);
    }
    return added;
  }

  async hget(key, field) {
    this._purgeIfExpired(key);
    const h = this.hashes.get(key);
    return h && h.has(field) ? h.get(field) : null;
  }

  async hgetall(key) {
    this._purgeIfExpired(key);
    const h = this.hashes.get(key);
    if (!h) return {};
    const obj = {};
    for (const [k, v] of h.entries()) obj[k] = v;
    return obj;
  }

  async hdel(key, ...fields) {
    this._purgeIfExpired(key);
    const h = this.hashes.get(key);
    if (!h) return 0;
    let deleted = 0;
    for (const f of fields) {
      if (h.delete(f)) deleted += 1;
    }
    return deleted;
  }

  async hexists(key, field) {
    this._purgeIfExpired(key);
    const h = this.hashes.get(key);
    return h && h.has(field) ? 1 : 0;
  }

  async sadd(key, ...members) {
    this._purgeIfExpired(key);
    let s = this.sets.get(key);
    if (!s) {
      s = new Set();
      this.sets.set(key, s);
    }
    let added = 0;
    for (const m of members) {
      const val = String(m);
      if (!s.has(val)) {
        s.add(val);
        added += 1;
      }
    }
    return added;
  }

  async srem(key, ...members) {
    this._purgeIfExpired(key);
    const s = this.sets.get(key);
    if (!s) return 0;
    let removed = 0;
    for (const m of members) {
      if (s.delete(String(m))) removed += 1;
    }
    return removed;
  }

  async scard(key) {
    this._purgeIfExpired(key);
    const s = this.sets.get(key);
    return s ? s.size : 0;
  }

  async sismember(key, member) {
    this._purgeIfExpired(key);
    const s = this.sets.get(key);
    return s && s.has(String(member)) ? 1 : 0;
  }

  async rpush(key, ...values) {
    this._purgeIfExpired(key);
    let l = this.lists.get(key);
    if (!l) {
      l = [];
      this.lists.set(key, l);
    }
    for (const v of values) l.push(String(v));
    return l.length;
  }

  async lpush(key, ...values) {
    this._purgeIfExpired(key);
    let l = this.lists.get(key);
    if (!l) {
      l = [];
      this.lists.set(key, l);
    }
    for (const v of values) l.unshift(String(v));
    return l.length;
  }

  async lpop(key) {
    this._purgeIfExpired(key);
    const l = this.lists.get(key);
    if (!l || l.length === 0) return null;
    return l.shift();
  }

  async lrem(key, _count, value) {
    this._purgeIfExpired(key);
    const l = this.lists.get(key);
    if (!l) return 0;
    const before = l.length;
    const filtered = l.filter((item) => item !== String(value));
    this.lists.set(key, filtered);
    return before - filtered.length;
  }

  async llen(key) {
    this._purgeIfExpired(key);
    const l = this.lists.get(key);
    return l ? l.length : 0;
  }

  async lrange(key, start, stop) {
    this._purgeIfExpired(key);
    const l = this.lists.get(key);
    if (!l) return [];
    const end = stop < 0 ? l.length + stop + 1 : stop + 1;
    return l.slice(start, end);
  }

  async ltrim(key, start, stop) {
    this._purgeIfExpired(key);
    const l = this.lists.get(key);
    if (!l) return 'OK';
    const s = start < 0 ? Math.max(0, l.length + start) : start;
    const e = stop < 0 ? l.length + stop + 1 : stop + 1;
    this.lists.set(key, l.slice(s, e));
    return 'OK';
  }

  _execSyncCommand(cmd, args) {
    const c = cmd.toUpperCase();
    switch (c) {
      case 'HGET': {
        this._purgeIfExpired(args[0]);
        const h = this.hashes.get(args[0]);
        return h && h.has(args[1]) ? h.get(args[1]) : null;
      }
      case 'HSET': {
        this._purgeIfExpired(args[0]);
        let h = this.hashes.get(args[0]);
        if (!h) {
          h = new Map();
          this.hashes.set(args[0], h);
        }
        let added = 0;
        for (let i = 1; i < args.length; i += 2) {
          if (!h.has(args[i])) added += 1;
          h.set(args[i], String(args[i + 1]));
        }
        return added;
      }
      case 'HEXISTS': {
        this._purgeIfExpired(args[0]);
        const h = this.hashes.get(args[0]);
        return h && h.has(args[1]) ? 1 : 0;
      }
      case 'EXISTS': {
        let count = 0;
        for (const k of args) {
          this._purgeIfExpired(k);
          if (
            this.strings.has(k) ||
            this.hashes.has(k) ||
            this.sets.has(k) ||
            this.lists.has(k)
          ) {
            count += 1;
          }
        }
        return count;
      }
      case 'DEL': {
        let count = 0;
        for (const k of args) {
          this._purgeIfExpired(k);
          if (
            this.strings.has(k) ||
            this.hashes.has(k) ||
            this.sets.has(k) ||
            this.lists.has(k)
          ) {
            count += 1;
          }
          this._deleteKey(k);
        }
        return count;
      }
      case 'SET': {
        const key = args[0];
        this._deleteKey(key);
        this.strings.set(key, String(args[1]));
        for (let i = 2; i < args.length; i += 1) {
          if (String(args[i]).toUpperCase() === 'EX' && args[i + 1] !== undefined) {
            this.expiries.set(key, Date.now() + Number(args[i + 1]) * 1000);
            i += 1;
          }
        }
        return 'OK';
      }
      case 'SADD': {
        this._purgeIfExpired(args[0]);
        let s = this.sets.get(args[0]);
        if (!s) {
          s = new Set();
          this.sets.set(args[0], s);
        }
        let added = 0;
        for (let i = 1; i < args.length; i += 1) {
          if (!s.has(String(args[i]))) {
            s.add(String(args[i]));
            added += 1;
          }
        }
        return added;
      }
      case 'SREM': {
        this._purgeIfExpired(args[0]);
        const s = this.sets.get(args[0]);
        if (!s) return 0;
        let rem = 0;
        for (let i = 1; i < args.length; i += 1) {
          if (s.delete(String(args[i]))) rem += 1;
        }
        return rem;
      }
      case 'SISMEMBER': {
        this._purgeIfExpired(args[0]);
        const s = this.sets.get(args[0]);
        return s && s.has(String(args[1])) ? 1 : 0;
      }
      case 'LLEN': {
        this._purgeIfExpired(args[0]);
        const l = this.lists.get(args[0]);
        return l ? l.length : 0;
      }
      case 'LPOP': {
        this._purgeIfExpired(args[0]);
        const l = this.lists.get(args[0]);
        return l && l.length > 0 ? l.shift() : null;
      }
      case 'RPUSH': {
        this._purgeIfExpired(args[0]);
        let l = this.lists.get(args[0]);
        if (!l) {
          l = [];
          this.lists.set(args[0], l);
        }
        for (let i = 1; i < args.length; i += 1) l.push(String(args[i]));
        return l.length;
      }
      case 'LREM': {
        this._purgeIfExpired(args[0]);
        const l = this.lists.get(args[0]);
        if (!l) return 0;
        const val = String(args[2]);
        const before = l.length;
        this.lists.set(
          args[0],
          l.filter((x) => x !== val)
        );
        return before - this.lists.get(args[0]).length;
      }
      default:
        throw new Error(`Unsupported Lua redis.call command: ${cmd}`);
    }
  }

  async eval(script, numKeys, ...keysAndArgs) {
    const L = lauxlib.luaL_newstate();
    lualib.luaL_openlibs(L);

    const keys = keysAndArgs.slice(0, numKeys).map(String);
    const argv = keysAndArgs.slice(numKeys).map(String);

    // Populate KEYS table (1-indexed)
    lua.lua_newtable(L);
    keys.forEach((k, idx) => {
      lua.lua_pushstring(L, to_luastring(k));
      lua.lua_rawseti(L, -2, idx + 1);
    });
    lua.lua_setglobal(L, to_luastring('KEYS'));

    // Populate ARGV table (1-indexed)
    lua.lua_newtable(L);
    argv.forEach((a, idx) => {
      lua.lua_pushstring(L, to_luastring(a));
      lua.lua_rawseti(L, -2, idx + 1);
    });
    lua.lua_setglobal(L, to_luastring('ARGV'));

    // Helper: Lua value -> JS value for cjson.encode
    const luaToJs = (idx) => {
      const absIdx = idx < 0 ? lua.lua_gettop(L) + idx + 1 : idx;
      const t = lua.lua_type(L, absIdx);
      if (t === lua.LUA_TSTRING) return to_jsstring(lua.lua_tostring(L, absIdx));
      if (t === lua.LUA_TNUMBER) return lua.lua_tonumber(L, absIdx);
      if (t === lua.LUA_TBOOLEAN) return Boolean(lua.lua_toboolean(L, absIdx));
      if (t === lua.LUA_TNIL) return null;
      if (t === lua.LUA_TTABLE) {
        const len = lua.lua_rawlen(L, absIdx);
        if (len > 0) {
          const arr = [];
          for (let i = 1; i <= len; i += 1) {
            lua.lua_rawgeti(L, absIdx, i);
            arr.push(luaToJs(-1));
            lua.lua_pop(L, 1);
          }
          return arr;
        }
        const obj = {};
        lua.lua_pushnil(L);
        while (lua.lua_next(L, absIdx) !== 0) {
          const key = to_jsstring(lua.lua_tostring(L, -2));
          obj[key] = luaToJs(-1);
          lua.lua_pop(L, 1);
        }
        return obj;
      }
      return null;
    };

    // Provide cjson.encode
    lua.lua_newtable(L);
    lua.lua_pushjsfunction(L, (state) => {
      const val = luaToJs(1);
      lua.lua_pushstring(state, to_luastring(JSON.stringify(val)));
      return 1;
    });
    lua.lua_setfield(L, -2, to_luastring('encode'));
    lua.lua_setglobal(L, to_luastring('cjson'));

    // Provide redis.call
    lua.lua_newtable(L);
    lua.lua_pushjsfunction(L, (state) => {
      const nargs = lua.lua_gettop(state);
      const cmd = to_jsstring(lua.lua_tostring(state, 1));
      const args = [];
      for (let i = 2; i <= nargs; i += 1) {
        args.push(to_jsstring(lua.lua_tostring(state, i)));
      }
      const res = this._execSyncCommand(cmd, args);
      if (res === null || res === undefined) {
        lua.lua_pushboolean(state, 0); // Redis Lua returns false for nil
      } else if (typeof res === 'number') {
        lua.lua_pushnumber(state, res);
      } else {
        lua.lua_pushstring(state, to_luastring(String(res)));
      }
      return 1;
    });
    lua.lua_setfield(L, -2, to_luastring('call'));
    lua.lua_setglobal(L, to_luastring('redis'));

    const status = lauxlib.luaL_dostring(L, to_luastring(script));
    if (status !== lua.LUA_OK) {
      const errMsg = to_jsstring(lua.lua_tostring(L, -1));
      throw new Error(`Lua execution error: ${errMsg}`);
    }

    const result = luaToJs(-1);
    return result;
  }
}
