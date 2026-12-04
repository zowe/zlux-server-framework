
/*
  This program and the accompanying materials are
  made available under the terms of the Eclipse Public License v2.0 which accompanies
  this distribution, and is available at https://www.eclipse.org/legal/epl-v20.html
  
  SPDX-License-Identifier: EPL-2.0
  
  Copyright Contributors to the Zowe Project.
*/
const Promise = require('bluebird');
const util = require('./util');
const constants = require('./unp-constants');
const crypto = require('crypto');
const pluginStorage = require('./pluginStorage');

const authLogger = util.loggers.authLogger;
const REASON_ZLUX_SESSION_EXPIRE = 'ZLUXSessionExp';

//It is not enough for an auth to not return an expiration value, or 0. It must be explicit
const TIMEOUT_VALUE_NO_EXPIRE = -1;

const HTTP_STATUS_PRECONDITION_REQUIRED = 428;

// synthetic storage id, not a real plugin -- namespaces this in the same cluster/HA storage other plugins use
const LOGIN_RATE_LIMIT_STORAGE_ID = 'org.zowe.zlux.loginRateLimit';
const DEFAULT_LOGIN_RATE_LIMIT = Object.freeze({
  enabled: true,
  maxAttempts: 5,
  windowMS: 60000,
  lockoutMS: 5000,
  lockoutBackoffMultiplier: 5,
  maxLockoutMS: 1800000,
  trackByIP: true,
  trackByUsername: true
});
const EXPIRED_PASSWORD = 'Expired Password';

function initZLUXSession(req) {
  if (!req.session.zlux) {
    req.session.zlux = {};
  }
}

function getAuthHandler(req, authManager) {
  const appData = req[`${constants.APP_NAME}Data`];
  if (appData.service && appData.service.def) {
    const service = appData.service.def;
    const authenticationData = service.configuration.getContents(
        ['authentication.json']);
    if (authenticationData) {
      return authManager.getAuthHandlerForService(authenticationData);
    }
  } 
  return authManager.getBestAuthenticationHandler(null);
}

function getHandlerSessionUsername(handlerResult) {
  return handlerResult ? handlerResult.username : undefined;
}

function getAuthPluginSession(req, pluginID, dflt) {
  if (req.session && req.session.authPlugins) {
    let value = req.session.authPlugins[pluginID];
    if (value) {
      return value;
    }
  }
  return dflt;
}

function setAuthPluginSession(req, pluginID, authPluginSession) {
  if (req.session) {
    // FIXME Note that it does something only when req.session.authPlugins[pluginID] is 
    // undefined. Otherwise it does nothing (see getAuthPluginSession()) 
    // -- don't get confused

    if (!req.session.authPlugins) {
      req.session.authPlugins = {};
    }

    req.session.authPlugins[pluginID] = authPluginSession;
  }
}

function getRelevantHandlers(authManager, body) {
  let handlers = authManager.getAllHandlers();
  if (body && Array.isArray(body.categories)) {
    const authCategories = {};
    body.categories.map(t => authCategories[t] = true);
    handlers = handlers.filter(h => 
      authCategories.hasOwnProperty(h.pluginDef.authenticationCategory));
  }
  return handlers;
}

const restorePluginHaSession = Promise.coroutine(function*(req, handler, authPluginID, authPluginSession) {
  const result = yield handler.restoreSessionState(req, authPluginSession);
  if (result.success) {
    yield regenerateSessionId(req);
  }
  if (result.success && result.expms !== TIMEOUT_VALUE_NO_EXPIRE) {
    initZLUXSession(req);
    req.session.zlux.expirationTime = Date.now() + result.expms;
  }
  setAuthPluginSession(req, authPluginID, authPluginSession);
});

const regenerateSessionId = function (request) {
  return new Promise((resolve, reject) => {
    request.session.regenerate(err => {
      if (err) {
        reject(err);
      } else {
        resolve();
      }
    });
  })
}

/*
 * Copies plain objects and arrays, so that the copy shares no containers with
 * the original. Other values are used as they are.
 */
function copySessionValue(value) {
  if (Array.isArray(value)) {
    return value.map(copySessionValue);
  }
  if (value !== null && typeof value === 'object'
      && Object.getPrototypeOf(value) === Object.prototype) {
    const copy = {};
    for (const key of Object.keys(value)) {
      copy[key] = copySessionValue(value[key]);
    }
    return copy;
  }
  return value;
}

/*
 * The cookies the client holds after this response: the request cookies,
 * updated by the auth plugin cookies set on the response (see addHandlerResult).
 */
function getCookiesAfterResponse(requestCookies, responseCookies) {
  const cookies = Object.assign({}, requestCookies);
  const now = Date.now();
  for (const cookie of responseCookies) {
    if (!cookie || !cookie.name || !cookie.value) {
      continue;
    }
    const options = cookie.options || {};
    const removed = (options.expires && new Date(options.expires).getTime() <= now)
          || (typeof options.maxAge === 'number' && options.maxAge <= 0);
    if (removed) {
      delete cookies[cookie.name];
    } else {
      cookies[cookie.name] = cookie.value;
    }
  }
  return cookies;
}

/*
 * Moves the session data to a new session ID and discards the current ID.
 * The data is copied rather than shared, because a request that is still being
 * served under the current ID saves its session again when it ends.
 */
const moveSessionToNewId = Promise.coroutine(function*(req, responseCookies) {
  const previousSession = req.session;
  // An HA session ID is derived from request cookies (see generateHaSessionId),
  // so generate it from the cookies the client holds after this response.
  const requestCookies = req.cookies;
  req.cookies = getCookiesAfterResponse(requestCookies, responseCookies);
  try {
    yield regenerateSessionId(req);
  } finally {
    req.cookies = requestCookies;
  }
  for (const key of Object.keys(previousSession)) {
    if (key !== 'cookie') {
      req.session[key] = copySessionValue(previousSession[key]);
    }
  }
});

function hasAuthenticatedPlugin(req, authManager) {
  return authManager.getAllHandlers().some((handler) => {
    try {
      return !!handler.getStatus(getAuthPluginSession(req, handler.pluginID, {})).authenticated;
    } catch (e) {
      return false;
    }
  });
}

function AuthResponse() {
  /* TODO 
   * this.doctype = ...;
   * this.version = ...;
   */
  this.categories = {};
}
AuthResponse.prototype = {
  constructor: AuthResponse,
  
  /**
   * Takes a report from an auth plugin and adds it to the structure 
   */
  addHandlerResult(handlerResult, handler, res, cookies) {
    const pluginID = handler.pluginID;
    let authCategories;
    if (handler.getCategories) {
      authCategories = handler.getCategories();
    } else if (handler.pluginDef.authenticationCategories) {
      authCategories = handler.pluginDef.authenticationCategories;
    } else {
      authCategories = [handler.pluginDef.authenticationCategory];
    }
    authCategories.forEach((authCategory)=> {
      const authCategoryResult = util.getOrInit(this.categories, authCategory, {
        [this.keyField]: false,
        plugins: {}
      });
      if (handlerResult[this.keyField]) {
        authCategoryResult[this.keyField] = true;
      }
      authCategoryResult.plugins[pluginID] = handlerResult;
    });
    if (typeof handler.getCapabilities === 'function') {
      handlerResult.capabilities = handler.getCapabilities();
    }
    //alert client of when this session expires one way or another
    if (handlerResult.authenticated && !handlerResult.expms) {
      //handler may only know expiration time due to login process, as a response,
      //or may know ahead of time due to set value or retrievable server config.
      handlerResult.expms = handler.sessionExpirationMS;
    }
    //overall expiration when last auth expires
    if (!this.expms
        || (handlerResult.expms && handlerResult.expms > this.expms)) {
      this.expms = handlerResult.expms;
    }

    if (cookies) {
      cookies.forEach((cookie)=> {
        if (cookie.name && cookie.value) {
          try {
            res.cookie(cookie.name,cookie.value,cookie.options);
          } catch (e) {
            authLogger.warn(`Auth handler ${handler.pluginDef.identifier} caused exception when setting cookie`);
          }
        }
      });
    }
  },
  
  /**
   * Checks if all auth types are successful (have at least one succesful plugin)
   * and updates the summary field on this object
   */
  updateStatus(defaultExpiration) {
    let result = false;
    for (const type of Object.keys(this.categories)) {
      const authCategoryResult = this.categories[type];
      if (typeof authCategoryResult !== "object") {
        continue;
      }
      if (!authCategoryResult[this.keyField]) {
        result = false;
        break;
      } else {
        result = true;
      }
    }
    //default expiration if none found
    if (!this.expms && (defaultExpiration != -1)) {
      this.expms = defaultExpiration;
    }
    this[this.keyField] = result;
  }
}

function LoginResult() {
  AuthResponse.call(this);
}
LoginResult.prototype = {
  constructor: LoginResult,
  __proto__: AuthResponse.prototype,
  
  keyField: "success"
}

function StatusResponse() {
  AuthResponse.call(this);
}
StatusResponse.prototype = {
  constructor: StatusResponse,
  __proto__: AuthResponse.prototype,
  
  keyField: "authenticated"
}

const SESSION_ACTION_TYPE_AUTHENTICATE = 1;
const SESSION_ACTION_TYPE_REFRESH = 2;

/*
 * Assumes req.session is there and behaves as it should
 */
module.exports = function(authManager, cookieIdentifier, isSecurePort, loginRateLimitConfig) {
  const cookieName = util.getCookieName(cookieIdentifier);
  const rateLimitConf = Object.assign({}, DEFAULT_LOGIN_RATE_LIMIT, loginRateLimitConfig || {});
  // Lazily constructed: PluginStorageFactory snapshots apimlStorage.isConfigured()
  // at construction time, and apimlStorage isn't configured yet when WebAuth()
  // is invoked during server startup -- building this eagerly would permanently
  // miss the HA/caching-service backing store even once APIML comes up.
  let loginRateLimitStorage = null;
  function _getLoginRateLimitStorage() {
    if (!loginRateLimitStorage) {
      loginRateLimitStorage = pluginStorage.PluginStorageFactory(LOGIN_RATE_LIMIT_STORAGE_ID, authLogger);
    }
    return loginRateLimitStorage;
  }

  /*
   * Storage keys a login attempt from this request should be tracked/checked
   * under. /auth and the gateway/zaas emulation login aliases all funnel
   * through _authenticateOrRefresh, so this one keyset covers every alias.
   */
  function _rateLimitKeys(req) {
    const keys = [];
    if (rateLimitConf.trackByIP && req.ip) {
      keys.push('ip:' + req.ip);
    }
    const username = req.body && req.body.username;
    if (rateLimitConf.trackByUsername && username) {
      keys.push('user:' + String(username).toUpperCase());
    }
    return keys;
  }

  // Fails open (attempt allowed) on storage errors rather than blocking login
  // when the cluster/HA storage backend is unreachable.
  const _checkLoginRateLimit = Promise.coroutine(function*(req) {
    if (!rateLimitConf.enabled) {
      return { locked: false };
    }
    const now = Date.now();
    let retryAfterSec = 0;
    for (const key of _rateLimitKeys(req)) {
      try {
        const entry = yield _getLoginRateLimitStorage().get(key);
        if (entry && entry.lockedUntilMs > now) {
          retryAfterSec = Math.max(retryAfterSec, Math.ceil((entry.lockedUntilMs - now) / 1000));
        }
      } catch (e) {
        authLogger.warn(`ZWED0186W`, e.message); //Login rate limit read failed for key=${key}, allowing attempt. Error=%s
      }
    }
    return retryAfterSec > 0 ? { locked: true, retryAfterSec } : { locked: false };
  });

  /*
   * On failure, increments the attempt counter and, once maxAttempts is hit,
   * locks the key out and escalates lockoutMs (via lockoutBackoffMultiplier,
   * capped at maxLockoutMS) for the next time it happens.
   * On success, only the per-username counter is cleared -- the per-IP
   * counter is left alone since a source that was also guessing other
   * accounts stays suspicious even after one login succeeds.
   */
  const _recordLoginResult = Promise.coroutine(function*(req, success) {
    if (!rateLimitConf.enabled) {
      return;
    }
    const now = Date.now();
    for (const key of _rateLimitKeys(req)) {
      try {
        if (success) {
          if (key.startsWith('user:')) {
            const entry = yield _getLoginRateLimitStorage().get(key);
            if (entry) {
              yield _getLoginRateLimitStorage().delete(key);
            }
          }
          continue;
        }
        const entry = yield _getLoginRateLimitStorage().get(key);
        let count, windowStartMs, lockoutMs;
        if (!entry || (now - entry.windowStartMs) > rateLimitConf.windowMS) {
          count = 1;
          windowStartMs = now;
          lockoutMs = rateLimitConf.lockoutMS;
        } else {
          count = entry.count + 1;
          windowStartMs = entry.windowStartMs;
          lockoutMs = entry.lockoutMs || rateLimitConf.lockoutMS;
        }
        let lockedUntilMs = 0;
        if (count >= rateLimitConf.maxAttempts) {
          lockedUntilMs = now + lockoutMs;
          count = 0;
          windowStartMs = now;
          lockoutMs = Math.min(lockoutMs * rateLimitConf.lockoutBackoffMultiplier, rateLimitConf.maxLockoutMS);
        }
        yield _getLoginRateLimitStorage().set(key, { count, windowStartMs, lockoutMs, lockedUntilMs });
      } catch (e) {
        authLogger.warn('ZWED0187W', e.message); //Login rate limit write failed for key=${key}. Error=${e.message}`);
      }
    }
  });

  const _doLogoutInner = Promise.coroutine(function*(req, res, responseFormatter) {
    //FIXME XSRF
    const handlers = getRelevantHandlers(authManager, req.body);
    const result = new LoginResult();     
    let authServiceHandleMaps;
    if (req[`${constants.APP_NAME}Data`] && req[`${constants.APP_NAME}Data`].webApp && 
      req[`${constants.APP_NAME}Data`].webApp.authServiceHandleMaps) {
      authServiceHandleMaps = req[`${constants.APP_NAME}Data`].webApp.authServiceHandleMaps
    }

    for (const handler of handlers) {
      const pluginID = handler.pluginID;
      if (authServiceHandleMaps) {
        if (req[`${constants.APP_NAME}Data`].plugin) {
          req[`${constants.APP_NAME}Data`].plugin.services = authServiceHandleMaps[pluginID];
        }
      }

      let handlerResult;
      if (handler.getCapabilities) {
        try {
          let authPluginSession = getAuthPluginSession(req, pluginID, {});
          let caps = handler.getCapabilities();
          let status;
          if (caps.canGetStatus === true) {
            status = handler.getStatus(authPluginSession);
          }
          if (caps.canLogout === true) {
            authLogger.debug(`${req.session.id}: Initiating logout with ${handler.pluginID}`);            
            handlerResult = yield handler.logout(req, authPluginSession);
          } else {
            handlerResult = {success: true};
          }
          authLogger.info("ZWED0205I", getHandlerSessionUsername(status), pluginID);
        } catch (e) {
          handlerResult = {success: false, reason: e.message};
        }
      } else {
        handlerResult = {success: true};
      }
      result.addHandlerResult(handlerResult, handler, res, handlerResult.cookies);
      if (req.session.authPlugins) {
        delete req.session.authPlugins[pluginID];
      }
    }

    result.updateStatus(-1);
    if (!req.session.authPlugins || Object.keys(req.session.authPlugins).length == 0) {
      if (req.session.id) {
        req.session.zlux = undefined;
        req.sessionStore.destroy(req.session.id);
      }
      req.session.id = null;
      res.clearCookie(cookieName, { path: '/',
                                                   httpOnly: true,
                                                   sameSite: true,
                                                   secure: isSecurePort});
    }

    if (responseFormatter && typeof responseFormatter.sendLogoutResult === 'function') {
      responseFormatter.sendLogoutResult(res, result);
    } else {
      res.status(result.success ? 200 : 500).json(result);
    }
    return;
  });

  const _passwordResetInner = Promise.coroutine(function*(req, res, type) {
    const handlers = authManager.getAllHandlers();
    let handlerResult;
    for (const handler of handlers) {
      const pluginID = handler.pluginID;
      if (pluginID == req.body.serviceHandler) {
        if (handler.getCapabilities) {
          try {
            let authPluginSession = getAuthPluginSession(req, pluginID, {});
            let caps = handler.getCapabilities();
            if (caps.canResetPassword == true) {
              authLogger.debug(`${req.session.id}: Initiating passwordReset with ${handler.pluginID}`);
              handlerResult = yield handler.passwordReset(req, authPluginSession);
            } else {
              handlerResult = { success: false, response: "Password reset not available"};
            }
          } catch (e) {
            handlerResult = {success: false, response: e.message};
          }
        } else {
          handlerResult = {success: false};
        }
        res.status(handlerResult.success? 200 : 500).json(handlerResult);
        return;
      }
    }
    handlerResult = {success: false, response: "Authentication service for password reset not found"};
    res.status(400).json(handlerResult);
    return;
  });

  const APPLID_PATTERN = /^[A-Za-z0-9@#$]{1,8}$/;

  const _passTicketInner = Promise.coroutine(function*(req, res, responseFormatter) {
    const applicationName = req.body && req.body.applicationName;
    if (!applicationName || !APPLID_PATTERN.test(applicationName)) {
      const error = {error: "ZWED0162E - applicationName missing or invalid"};
      if (responseFormatter && typeof responseFormatter.sendPassTicketError === 'function') {
        responseFormatter.sendPassTicketError(res, 400, error);
      } else {
        res.status(400).json(error);
      }
      return;
    }
    let handler;
    if (req.body.serviceHandler) {
      const handlers = authManager.getAllHandlers();
      handler = handlers.find(h => h.pluginID === req.body.serviceHandler);
      if (!handler) {
        const error = {error: "ZWED0163E - No handler available"};
        if (responseFormatter && typeof responseFormatter.sendPassTicketError === 'function') {
          responseFormatter.sendPassTicketError(res, 400, error);
        } else {
          res.status(400).json(error);
        }
        return;
      }
    } else {
      handler = getAuthHandler(req, authManager);
    }
    if (!handler) {
      res.status(401).json({error: "ZWED0164E - No handler available"});
      return;
    }
    const hasCapability = typeof handler.getCapabilities === 'function'
      && handler.getCapabilities().canIssuePasstickets === true;
    if (!hasCapability) {
      const error = {error: "ZWED0165E - No handler available"};
      if (responseFormatter && typeof responseFormatter.sendPassTicketError === 'function') {
        responseFormatter.sendPassTicketError(res, 501, error);
      } else {
        res.status(501).json(error);
      }
      return;
    }
    const pluginID = handler.pluginID;
    const authPluginSession = getAuthPluginSession(req, pluginID, {});
    try {
      authLogger.debug("PassTicket requested for applid=%s", applicationName);
      const result = yield handler.generatePassTicket(req, authPluginSession, applicationName);
      if (responseFormatter && typeof responseFormatter.sendPassTicketResult === 'function') {
        responseFormatter.sendPassTicketResult(res, result);
      } else {
        res.status(200).json(result);
      }
    } catch (e) {
      authLogger.severe("ZWED0166E", e.message); // - PassTicket generation failed: %s", e.message);
      const error = {error: `ZWED0166E - ${e.message}`};
      if (responseFormatter && typeof responseFormatter.sendPassTicketError === 'function') {
        responseFormatter.sendPassTicketError(res, 500, error);
      } else {
        res.status(500).json(error);
      }
    }
  });

  const _authenticateOrRefresh = Promise.coroutine(function*(req, res, type, responseFormatter) {
    let functionName;
    if (type == SESSION_ACTION_TYPE_AUTHENTICATE) {
      functionName = 'authenticate';
    } else if (type == SESSION_ACTION_TYPE_REFRESH) {
      functionName = 'refreshStatus';
    } else {
      res.status(500).json({error: "ZWED0142E - Invalid session action type attempted"});
      return;
    }
    if (type == SESSION_ACTION_TYPE_AUTHENTICATE) {
      const limitCheck = yield _checkLoginRateLimit(req);
      if (limitCheck.locked) {
        res.set('Retry-After', String(limitCheck.retryAfterSec));
        if (responseFormatter && typeof responseFormatter.sendRateLimitError === 'function') {
          responseFormatter.sendRateLimitError(res, limitCheck.retryAfterSec);
        } else {
          res.status(429).json({
            success: false,
            reason: 'TooManyAttempts',
            error: {message: `Login failed`}
          });
        }
        return;
      }
    }
    try {
      authLogger.debug(`${req.session.id}: Initiating ${functionName}`);
      const result = new LoginResult();
      const handlers = getRelevantHandlers(authManager, req.body);
      const authServiceHandleMaps = 
            req[`${constants.APP_NAME}Data`].webApp.authServiceHandleMaps;

      const timeout = req.session.zlux ? req.session.zlux.expirationTime : 0;
      // A login is a call that can take the session from unauthenticated to
      // authenticated. Its handlers work on copies of their session state,
      // which are stored once the session has a new ID (when any login succeeded).
      const isLogin = type == SESSION_ACTION_TYPE_AUTHENTICATE
            || !hasAuthenticatedPlugin(req, authManager);
      const loginPluginSessions = {};
      const responseCookies = [];
      let loginSucceeded = false;
      for (const handler of handlers) {
        const pluginID = handler.pluginID;
        let authPluginSession = getAuthPluginSession(req, pluginID, {});
        if (isLogin) {
          authPluginSession = copySessionValue(authPluginSession);
        }
        req[`${constants.APP_NAME}Data`].plugin.services = 
          authServiceHandleMaps[pluginID];
        
        const authHandlerStatus = handler.getStatus(authPluginSession);
        const wasAuthenticated = authHandlerStatus.authenticated;
        const hasGetCapabilities = !!((typeof handler.getCapabilities) === 'function');
        let handlerResult;

       if(!hasGetCapabilities){
        authLogger.warn(`ZWED0066W`, pluginID); //authLogger.warn(`${pluginID}: getCapabilities() is not a function`);
       }

        if(type === SESSION_ACTION_TYPE_REFRESH){
          if(authManager.sessionTimeoutMs !== TIMEOUT_VALUE_NO_EXPIRE
              && (timeout && timeout < Date.now())){
            req.session.zlux = undefined;
            handlerResult = {success:false, reason:REASON_ZLUX_SESSION_EXPIRE};
          } else if (hasGetCapabilities && handler.getCapabilities().canRefresh){
            handlerResult = yield handler.refreshStatus(req, authPluginSession);
          } else if (hasGetCapabilities && handler.getCapabilities().canGetStatus){
            handlerResult = handler.getStatus(authPluginSession);
            if (!handlerResult.authenticated) {
              handlerResult = yield handler.authenticate(req, authPluginSession);
            } else {
              handlerResult.success = handlerResult.authenticated;
              delete handlerResult.authenticated;
            }
          } else {
            handlerResult = { success: true };
          }
        } else if(type == SESSION_ACTION_TYPE_AUTHENTICATE){
          handlerResult = yield handler.authenticate(req, authPluginSession);
        }
        let resultCopy = Object.assign({},handlerResult);
        //dont print
        delete resultCopy.cookies;
        delete resultCopy.password;
        if (handlerResult.success) {
          authLogger.info(`ZWED0070I`, getHandlerSessionUsername(resultCopy), pluginID, functionName, JSON.stringify(resultCopy)); //User=%s (%s): Session %s successful. Plugin response: %s
        } else {
          //new sessions get a refresh call which always fails unless sso is involved, so don't warn for this.
          authLogger[type === SESSION_ACTION_TYPE_AUTHENTICATE ? 'warn' : 'debug'](`ZWED0003W`,
            getHandlerSessionUsername(resultCopy), pluginID, functionName, JSON.stringify(resultCopy));
          //User=%s (%s): Session %s failed. Plugin response: %s
        }
        //do not modify session if not authenticated or deauthenticated
        if (wasAuthenticated || handlerResult.success) {
          if (isLogin) {
            loginPluginSessions[pluginID] = authPluginSession;
          } else {
            setAuthPluginSession(req, pluginID, authPluginSession);
          }
        }
        if (isLogin && handlerResult.success
            && (type == SESSION_ACTION_TYPE_AUTHENTICATE
                || handler.getStatus(authPluginSession).authenticated)) {
          loginSucceeded = true;
        }
        if (Array.isArray(handlerResult.cookies)) {
          responseCookies.push(...handlerResult.cookies);
        }
        result.addHandlerResult(resultCopy, handler, res, handlerResult.cookies);
      }

      if (loginSucceeded) {
        yield moveSessionToNewId(req, responseCookies);
      }
      for (const pluginID of Object.keys(loginPluginSessions)) {
        setAuthPluginSession(req, pluginID, loginPluginSessions[pluginID]);
      }
      result.updateStatus(authManager.sessionTimeoutMs);
      if (result.expms !== TIMEOUT_VALUE_NO_EXPIRE) {
        initZLUXSession(req);
        req.session.zlux.expirationTime = Date.now() + result.expms;
      }
      result.defaultCategory = authManager.defaultType;
      const wasExpiredPassword = Object.values(result.categories).some(
        authObject => authObject.success == false &&
          Object.values(authObject.plugins).some(p => p.reason == EXPIRED_PASSWORD)
      );
      if (type == SESSION_ACTION_TYPE_AUTHENTICATE) {
        yield _recordLoginResult(req, result.success);
      }
      if (responseFormatter && typeof responseFormatter.sendAuthResult === 'function') {
        responseFormatter.sendAuthResult(res, result, wasExpiredPassword);
      } else {
        if (wasExpiredPassword) {
          res.status(HTTP_STATUS_PRECONDITION_REQUIRED).json(result);
          return;
        }
        res.status(result.success ? 200 : 401).json(result);
      }
    } catch (e) {
      authLogger.warn("ZWED0067W", e); //authLogger.warn(e);
      if (responseFormatter && typeof responseFormatter.sendAuthException === 'function') {
        responseFormatter.sendAuthException(res, e);
      } else {
        res.status(500).send(e.message);
      }
      return;
    }
  });

  
  return {
    
    addProxyAuthorizations(req1, req2Options) {
      const handler = getAuthHandler(req1, authManager);
      if (!handler) {
        return;
      }
      const authPluginSession = getAuthPluginSession(req1, handler.pluginID, {});
      try {
        authLogger.debug(`${req1.session.id}: Initiating addProxyAuthorizations with ${handler.pluginID}`);
        handler.addProxyAuthorizations(req1, req2Options, authPluginSession);
      } catch (e) {
        authLogger.warn(`ZWED0068W`,e); //authLogger.warn(`Failed to set proxy authorizations. Error=`,e);
      }
    },

    processProxiedHeaders(req, headers) {
      const handler = getAuthHandler(req, authManager);
      if (handler && handler.processProxiedHeaders) {
        const authPluginSession = getAuthPluginSession(req, handler.pluginID, {});
        try {
          authLogger.debug(`${req.session.id}: Initiating processProxiedHeaders with ${handler.pluginID}`);
          return handler.processProxiedHeaders(req, headers, authPluginSession);
        } catch (e) {
          return headers;
        }
      } else {
        return headers;
      }
    },    
    
    getStatus(req, res) {
      const handlers = authManager.getAllHandlers();
      const result = new StatusResponse();
      for (const handler of handlers) {
        const pluginID = handler.pluginID;
        const authPluginSession = getAuthPluginSession(req, pluginID, {});
        let status;
        try {
          authLogger.debug(`${req.session.id}: Initiating getStatus with ${handler.pluginID}`);
          status = handler.getStatus(authPluginSession);
        } catch (error) {
          status = {
            error
          }
        }
        result.addHandlerResult(status, handler, res);
      }
      res.status(200).json(result);
    },

    refreshStatus(req, res) {
      return _authenticateOrRefresh(req, res, SESSION_ACTION_TYPE_REFRESH);
    },

    doRefresh(req, res, responseFormatter) {
      return _authenticateOrRefresh(req, res, SESSION_ACTION_TYPE_REFRESH, responseFormatter);
    },
    
    doLogin(req, res, responseFormatter) {
      return _authenticateOrRefresh(req, res, SESSION_ACTION_TYPE_AUTHENTICATE, responseFormatter);
    },

    doPasswordReset(req, res) {
      return _passwordResetInner(req, res);
    },

    doPassTicket(req, res, responseFormatter) {
      return _passTicketInner(req, res, responseFormatter);
    },
    
    doLogout(req, res, responseFormatter) {
      return _doLogoutInner(req, res, responseFormatter);
    },

    // This only checks to see if there is a username or not therefore it does
    // not fail even if it is not authenticated or authorized 
    semiAuthenticatedMiddleware: Promise.coroutine(function*(req, res, next) {
      try {
        const isWebsocket = req.url.endsWith(".websocket");
        if (isWebsocket && (res._header == null)) {
          //workaround for https://github.com/HenningM/express-ws/issues/64
          //copied from https://github.com/HenningM/express-ws/pull/92
          //TODO remove this once that bug is fixed
          res._header = '';
        }
        const handler = getAuthHandler(req, authManager);
        if (!handler) {
          res.status(401).send("Authentication failed: auth type missing")
          return;
        }
        const authPluginID = handler.pluginID;
        let result;
        const authPluginSession = getAuthPluginSession(req, authPluginID, {});
        authLogger.debug(`${req.session.id}: Initiating isAuthorized check with ${handler.pluginID}`);        
        result = yield handler.authorized(req, authPluginSession, {
          syncOnly: isWebsocket,
          bypassAuthorizatonCheck: !authManager.isRbacEnabled()
        });
        next();
        return;
      } catch (e) {
        console.warn("ZWED0155W - ", e);
        res.status(500).send("ZWED0155W - " + e.message);
        return;
      }
    }),
    
    middleware: Promise.coroutine(function*(req, res, next) {
      try {
        const isWebsocket = req.url.endsWith(".websocket");
        if (isWebsocket && (res._header == null)) {
          //workaround for https://github.com/HenningM/express-ws/issues/64
          //copied from https://github.com/HenningM/express-ws/pull/92
          //TODO remove this once that bug is fixed
          res._header = '';
        }
        //TODO maybe we should try all handlers in a category instead?
        //Or, should we denote one handler as "special"?
        const handler = getAuthHandler(req, authManager);
        if (!handler) {
          res.status(401).send('Authentication failed: auth type missing');
          return;
        }
        const authPluginID = handler.pluginID;
        let result;
        const sessionIsEmpty = !req.session.authPlugins && !req.session.zlux;
        const timeout = req.session.zlux ? req.session.zlux.expirationTime : 0;
        const haveToRestoreHaSession = sessionIsEmpty && util.isHaMode();
        if (!haveToRestoreHaSession && authManager.sessionTimeoutMs !== TIMEOUT_VALUE_NO_EXPIRE
            && (!timeout || timeout < Date.now())) {
          req.session.zlux = undefined;
          result = {authenticated:false, authorized: false};
        }
        else {
          const authPluginSession = getAuthPluginSession(req, authPluginID, {});
          const capabilities = typeof handler.getCapabilities === 'function' ? handler.getCapabilities() : undefined;
          if (haveToRestoreHaSession && capabilities && capabilities.haCompatible) {
            yield restorePluginHaSession(req, handler, authPluginID, authPluginSession);
          }
          authLogger.debug(`${req.session.id}: Initiating isAuthorized check with ${handler.pluginID}`);
          result = yield handler.authorized(req, authPluginSession, {
            syncOnly: isWebsocket,
            bypassAuthorizatonCheck: !authManager.isRbacEnabled()
          });
        }
        //we only care if its authorized
        if (!result.authorized) {
          const errorResponse = {
            /* TODO doctype/version */
            category: handler.pluginDef.authenticationCategory,
            pluginID: authPluginID,
            result
          };
          //and if not, we can distinguish why: unauthenticated or for
          //another reason
          if (!result.authenticated) {
            res.status(401).json(errorResponse);
            return;
          } else { 
            res.status(403).json(errorResponse);
            return;
          }
        } else {
          next();
          return;
        }
      } catch (e) {
        console.warn("ZWED0158W - ", e);
        res.status(500).send("ZWED0158W - " + e.message);
        return;
      }
    }),
    
    generateHaSessionId: function(request) {
      const handlers = authManager.getAllHandlers();
      for (const handler of handlers) {
        const capabilities = typeof handler.getCapabilities === 'function' ? handler.getCapabilities() : undefined;
        const canGenerateHaSessionId = capabilities ? capabilities.canGenerateHaSessionId : false;
        if (canGenerateHaSessionId) {
          const sessionId = handler.generateHaSessionId(request);
          if (sessionId) {
            return sessionId;
          }
        }
      }
      return crypto.randomBytes(24).toString('hex');
    },

    /*
     * Returns the first loaded auth plugin handler that advertises the named
     * boolean capability (e.g. 'canIssueJWT', 'canIssuePasstickets').
     * Returns null when no such handler is found.
     *
     * Callers use this to obtain a handler reference without taking a direct
     * dependency on a specific plugin module.
     */
    getCapablePlugin: function(capability) {
      const handlers = authManager.getAllHandlers();
      for (const handler of handlers) {
        const capabilities = typeof handler.getCapabilities === 'function' ? handler.getCapabilities() : undefined;
        if (capabilities && capabilities[capability] === true) {
          return handler;
        }
      }
      return null;
    },

  }
};


/*
  This program and the accompanying materials are
  made available under the terms of the Eclipse Public License v2.0 which accompanies
  this distribution, and is available at https://www.eclipse.org/legal/epl-v20.html
  
  SPDX-License-Identifier: EPL-2.0
  
  Copyright Contributors to the Zowe Project.
*/
