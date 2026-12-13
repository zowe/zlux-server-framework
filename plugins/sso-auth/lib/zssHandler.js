/*
  This program and the accompanying materials are
  made available under the terms of the Eclipse Public License v2.0 which accompanies
  this distribution, and is available at https://www.eclipse.org/legal/epl-v20.html
  
  SPDX-License-Identifier: EPL-2.0
  
  Copyright Contributors to the Zowe Project.
*/

const Promise = require('bluebird');
const ipaddr = require('ipaddr.js');
const url = require('url');
const zluxUtil = require('../../../lib/util.js');
const makeProfileNameForRequest = require('./safprofile').makeProfileNameForRequest;
const { TOKEN_NAME } = require('./localJwt');
const DEFAULT_CLASS = "ZOWE";
const ZSS_SESSION_TIMEOUT_HEADER = "session-expires-seconds";
const DEFAULT_EXPIRATION_MS = 3600000 //hour;
const HTTP_STATUS_PRECONDITION_REQUIRED = 428;
const COOKIE_NAME_BASE = 'jedHTTPSession.';

class ZssHandler {
  constructor(pluginDef, pluginConf, serverConf, context) {
    this.logger = context.logger;
    this.instanceID = serverConf.instanceID;
    this.sessionExpirationMS = DEFAULT_EXPIRATION_MS; //ahead of time assumption of unconfigurable zss session length
    const zoweInstanceId = serverConf.cookieIdentifier;
    const zssPort = serverConf.agent.https && serverConf.agent.https.port ? serverConf.agent.https.port : serverConf.agent.http.port;
    this.zssCookieName = zluxUtil.isHaMode() ? COOKIE_NAME_BASE + zoweInstanceId : COOKIE_NAME_BASE + zssPort;
    this.authorized = Promise.coroutine(function *authorized(request, sessionState, 
                                                             options) {
      const result = { authenticated: false, authorized: false };
      options = options || {};
      try {
        let bypassUrls = [
          '/login',
          '/logout',
          '/password',
          '/unixfile',
          '/datasetContents',
          '/VSAMdatasetContents',
          '/datasetMetadata',
          '/omvs',
          '/security-mgmt',
          '/passticket'
        ]
        const pathname = url.parse(request.originalUrl).pathname;
        const matchesPrefix = (prefix) => pathname === prefix || pathname.startsWith(prefix + '/');

        if (bypassUrls.some(matchesPrefix)) {
          result.authorized = true;
          this.setCookieFromRequest(request, sessionState);
          return result;
        }

        if (!sessionState.authenticated) {
          return result;
        }
        result.authenticated = true;
        request.username = sessionState.username;

        if (options.bypassAuthorizatonCheck) {
          result.authorized = true;
          this.setCookieFromRequest(request, sessionState);
          return result;
        }
        if (request.originalUrl.startsWith("/saf-auth")) {
          //The '/saf-auth' service must not be available to external callers.
          //Note that this potentially allows someone running the browser on
          //the same host to still access the service. However:
          // 1. That shouldn't be allowed
          // 2. They can run the request agains the ZSS host itself. The firewall
          //    would allow that. So, simply go back to item 1
          this._allowIfLoopback(request, result);
          if (result.authorized === true) {
            this.setCookieFromRequest(request, sessionState);
          }
          return result;
        }
        const resourceName = this._makeProfileName(request.originalUrl, 
                                                   request.method);
        this.logger.debug(`Sending isAuthorized request for ${sessionState.username}`);
        const httpResponse = yield this._callAgent(request.zluxData, 
                                                   sessionState.username,  resourceName);
        this._processAgentResponse(httpResponse, result, sessionState.username);
        return result;
      } catch (e) {
        this.logger.warn(`User ${sessionState.username}, `
                 + `authorization problem: ${e.message}`, e);
        result.authorized = false;
        result.message = "Problem checking auth permissions";
        return result;
      }
    })

  }

  logout(request, sessionState) {
    return new Promise((resolve, reject) => {
      sessionState.authenticated = false;
      delete sessionState.zssUsername;
      let options = {
        method: 'GET',
        headers: {'cookie': `${this.zssCookieName}=${request.cookies[this.zssCookieName]}`}
      };
      this.logger.debug(`Sending logout request for ${sessionState.username}`);
      request.zluxData.webApp.callRootService("logout", options).then((response) => {
        //did logout or already logged out
        if (response.statusCode === 200 || response.statusCode === 401) {
          resolve({ success: true, cookies: this.deleteClientCookie()});
        } else {
          resolve({ success: false, reason: response.statusCode });
        }
      }).catch((e) =>  {
        reject(e);
      });
    });
  }

  /**
   * Should be called e.g. when the users enters credentials
   * 
   * Supposed to change the state of the client-server session. NOP for 
   * stateless authentication (e.g. HTTP basic). 
   * 
   * `request` must be treated as read-only by the code. `sessionState` is this
   * plugin's private storage within the session (if stateful)
   * 
   * If auth doesn't fail, should return an object containing at least 
   * { success: true }. Should not reject the promise.
   */ 
  authenticate(request, sessionState) {
    return this._authenticateOrRefresh(request, sessionState, false).catch ((e)=> {
      this.logger.warn(e);
      return { success: false };
    });
  }
  
  cleanupSession(sessionState) {
    delete sessionState.zssUsername;
    //TODO zssCookies probably isnt needed anymore as they are sent to client, but continuing to manage it in case extenders were using it somehow
    delete sessionState.zssCookies;
  }

  deleteClientCookie() {
    return [
      {name:this.zssCookieName,
       value:'non-token',
       options: {httpOnly: true,
                 secure: true,
                 sameSite: true,
                 expires: new Date(1)}}
    ]
  }

  refreshStatus(request, sessionState) {
    return this._authenticateOrRefresh(request, sessionState, true).catch ((e)=> {
      this.logger.warn(e);
      //dont un-auth or delete cookie... perhaps this was a network error. Let session expire naturally if no success
      return { success: false };
    });
  }

  _authenticateOrRefresh(request, sessionState, isRefresh) {
    return new Promise((resolve, reject) => {
      let clientCookie;
      if (request.cookies) {
        clientCookie = request.cookies[this.zssCookieName];
      }
      if (isRefresh && !clientCookie) {
        resolve({success: false, error: {message: 'No cookie given for refresh or check'}});
        return;
      }
      let options = isRefresh ? {
        method: 'GET',
        headers: {'cookie': `${this.zssCookieName}=${clientCookie}`}
      } : {
        method: 'POST',
        body: request.body
      };
      this.logger.debug(`Sending login request for ${request.body && request.body.username ? request.body.username : sessionState.username}`);
      request.zluxData.webApp.callRootService("login", options).then((response) => {
        this.logger.debug(`Login rc=`,response.statusCode);
        if (response.statusCode == HTTP_STATUS_PRECONDITION_REQUIRED) {
          sessionState.authenticated = false;
          this.cleanupSession(sessionState);
          resolve({ success: false, reason: 'Expired Password', cookies: this.deleteClientCookie()});
        }
        let serverCookie, cookieValue;
        if (typeof response.headers['set-cookie'] === 'object') {
          for (const cookie of response.headers['set-cookie']) {
            const content = cookie.split(';')[0];
            let index = content.indexOf(this.zssCookieName);
            if (index >= 0) {
              serverCookie = content;
              cookieValue = content.substring(index+1+this.zssCookieName.length);
            }
          }
        }
        if (serverCookie) {
          if (!isRefresh) {
            sessionState.username = request.body.username.toUpperCase();
          }
          //intended to be known as result of network call
          sessionState.zssCookies = serverCookie;
          let expiresSec = response.headers[ZSS_SESSION_TIMEOUT_HEADER];
          let expiresMs = DEFAULT_EXPIRATION_MS;
          if (expiresSec) {
            expiresMs = expiresSec == -1 ? expiresSec : Number(expiresSec)*1000;
          }
          resolve({ success: true, username: sessionState.username, expms: expiresMs,
                    cookies: [{name:this.zssCookieName, value:cookieValue, options: {httpOnly: true, secure: true, sameSite: true, encode: String}}]});
        } else {
          let res = { success: false, error: {message: `ZSS ${response.statusCode} ${response.statusMessage}`,
                                              body: response.body}};
          if (response.statusCode === 500) {
            res.reason = 'ConnectionError';
          } else {
            res.reason = 'Unknown';
          }
          resolve(res);
        }
      }).catch((e) =>  {
        reject(e);
      });
    });
  }
  
  setCookieFromRequest(req, sessionState) {
    if (req.cookies && req.cookies[this.zssCookieName]) {
      sessionState.zssCookies = `${this.zssCookieName}=${req.cookies[this.zssCookieName]}`;
    }
  }

  // Forwards only the cookies ZSS itself recognizes (its own session cookie and/or
  // the apimlAuthenticationToken JWT), never the client's raw Cookie header.
  addProxyAuthorizations(req1, req2Options, sessionState) {
    const parts = [];
    if (sessionState.zssCookies) {
      parts.push(sessionState.zssCookies);
    }
    if (req1.cookies && req1.cookies[TOKEN_NAME]) {
      parts.push(`${TOKEN_NAME}=${req1.cookies[TOKEN_NAME]}`);
    }
    if (parts.length > 0) {
      req2Options.headers['cookie'] = parts.join('; ');
    }
  }

  passwordReset(request, sessionState) {
    return new Promise((resolve, reject) => {
      let options = {
        method: 'POST',
        body: request.body
      };
      this.logger.debug(`Sending password request for ${sessionState.username}`);
      request.zluxData.webApp.callRootService("password", options).then((response) => {
        if (response.statusCode === 200) {
          resolve({ success: true , response: JSON.parse(response.body)['status'] });
        } else {
          resolve({ success: false, responseCode: response.statusCode, response: JSON.parse(response.body)['status'] });
        }
      }).catch((e) =>  {
        reject(e);
      });
    });
  }

  requestPassTicket(request, sessionState, applicationName) {
    return new Promise((resolve, reject) => {
      let options = {
        method: 'POST',
        body: { applicationName }
      };
      this.logger.debug(`Requesting passticket for applid=${applicationName}`);
      request.zluxData.webApp.callRootService("passticket", options).then((response) => {
        if (response.statusCode === 200) {
          const body = JSON.parse(response.body);
          resolve({
            userId: body.userId,
            applicationName: body.applicationName,
            ticket: body.ticket
          });
        } else {
          let errorMessage;
          try {
            errorMessage = JSON.parse(response.body).error;
          } catch (e) {
            errorMessage = response.body;
          }
          reject(new Error(`ZWED0212E - PassTicket generation failed: ${errorMessage}`));
        }
      }).catch((e) => {
        reject(e);
      });
    });
  }
  
  _allowIfLoopback(request, result) {
    const requestIP = ipaddr.process(request.ip);
    if (requestIP.range() == "loopback") {
      result.authorized = true;
    } else {
      this.logger.warn(`Access to /saf-auth blocked, caller:  ${request.ip}`)
      result.authorized = false;
    }
  }
  
  _makeProfileName(reqUrl, method) {
    // originalUrl is a relative path, so strip any query or fragment rather than parsing it as an absolute URL
    let path = reqUrl.split(/[?#]/)[0];
    if (path.endsWith('/.websocket')) {
      path = path.slice(0, -'/.websocket'.length);
    }
    const resourceName = makeProfileNameForRequest(path, method, this.instanceID);
    return resourceName;
  }
  
  _callAgent(zluxData, userName, resourceName) {
    //console.log("resourceName", resourceName)
    userName = encodeURIComponent(userName);
    resourceName = encodeURI(resourceName);
    resourceName = resourceName.replace(/%/g,':');
    const path = `${resourceName}/READ`;
    //console.log('trying path ', path);
    //console.log(new Error("stack trace before calling root serivce"))
    this.logger.debug(`Sending saf-auth request`);
    return zluxData.webApp.callRootService("saf-auth", path);
  }
  
  _processAgentResponse(httpResponse, result, username) {
    if (!(200 <= httpResponse.statusCode && httpResponse.statusCode < 299)) {
      result.authorized = false;
      result.message = httpResponse.body;
    } else {
      //console.log("httpResponse.body", httpResponse.body)
      const responseBody = JSON.parse(httpResponse.body);
      if (responseBody.authorized === true) {
        result.authorized = true;
      } else if (responseBody.authorized === false) {
        result.authorized = false;
        result.message = responseBody.message;
      } else {
        result.authorized = false;
        result.message = "Problem checking access permissions";
        this.logger.warn(`User ${username}, `
            + `authorization problem: ${responseBody.message}`);
      }
    }
  }  
}

module.exports = function(pluginDef, pluginConf, serverConf, context) {
  return new ZssHandler(pluginDef, pluginConf, serverConf, context);
}
