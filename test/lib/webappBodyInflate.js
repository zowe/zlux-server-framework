/*
  This program and the accompanying materials are
  made available under the terms of the Eclipse Public License v2.0 which accompanies
  this distribution, and is available at https://www.eclipse.org/legal/epl-v20.html

  SPDX-License-Identifier: EPL-2.0

  Copyright Contributors to the Zowe Project.
*/

const assert = require('assert');
const express = require('express');
const http = require('http');
const zlib = require('zlib');
const util = require('../../lib/util');

// Request bodies with a Content-Encoding are only decompressed when
// components.app-server.node.inflate is true.
describe('request body inflate setting', function () {
  const configWith = (inflate) => ({ components: { 'app-server': { node: { inflate } } } });

  describe('util', function () {
    it('defaults to disabled when not configured', function () {
      assert.strictEqual(util.isRequestInflateEnabled(undefined), false);
      assert.strictEqual(util.isRequestInflateEnabled({}), false);
      assert.strictEqual(util.isRequestInflateEnabled({ components: { 'app-server': { node: {} } } }), false);
    });

    it('is enabled only when inflate is true', function () {
      assert.strictEqual(util.isRequestInflateEnabled(configWith(false)), false);
      assert.strictEqual(util.isRequestInflateEnabled(configWith(true)), true);
      assert.strictEqual(util.isRequestInflateEnabled(configWith('true')), true);
      assert.strictEqual(util.isRequestInflateEnabled(configWith('yes')), false);
      assert.strictEqual(util.isRequestInflateEnabled(configWith(1)), false);
    });

    it('getBodyParserOptions merges inflate without mutating the options', function () {
      const options = { type: 'text/plain' };
      assert.deepStrictEqual(util.getBodyParserOptions(configWith(true), options),
        { type: 'text/plain', inflate: true });
      assert.deepStrictEqual(options, { type: 'text/plain' });
      assert.deepStrictEqual(util.getBodyParserOptions(undefined), { inflate: false });
    });
  });

  describe('webapp', function () {
    let makeWebApp;

    before(function () {
      try {
        makeWebApp = require('../../lib/webapp').makeWebApp;
      } catch (e) {
        console.warn('Could not load webapp module:', e.message);
        this.skip();
      }
    });

    function makeApp(nodeOverrides) {
      const webApp = makeWebApp({
        zoweConfig: {
          zowe: { cookieIdentifier: 'test', externalDomains: ['localhost'] },
          components: {
            'app-server': {
              productDir: __dirname,
              checkReferrer: {},
              dataserviceAuthentication: { rbac: false, defaultAuthentication: 'fallback' },
              node: Object.assign({
                productCode: 'XXX',
                http: { port: 0, ipAddresses: [] },
                https: {},
                checkReferrer: {},
                mediationLayer: { enabled: false, server: { gatewayPort: 7554, gatewayHostname: 'localhost' } }
              }, nodeOverrides)
            }
          }
        },
        port: 31391,
        isHttps: false,
        proxiedHost: 'localhost',
        proxiedPort: 1,
        auth: {
          doLogin() {}, doPasswordReset() {}, doPassTicket() {}, getStatus() {}, doLogout() {}, refreshStatus() {},
          semiAuthenticatedMiddleware(req, res, next) { next(); },
          addProxyAuthorizations() {},
          processProxiedHeaders(req, headers) { return headers; },
          middleware(req, res, next) { next(); }
        }
      });
      // a private express app, so that routes do not leak between tests
      webApp.expressApp = express();
      webApp.installCommonMiddleware();
      webApp._installRootService('/echo', 'post', (req, res) => res.status(200).json(req.body),
        { needJson: true, needAuth: false });
      webApp.installRootServices();
      return webApp.expressApp;
    }

    const post = async (app, encoding, body, path = '/echo') => {
      const server = http.createServer(app);
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      try {
        const headers = { 'Content-Type': 'application/json', 'Connection': 'close' };
        if (encoding) {
          headers['Content-Encoding'] = encoding;
        }
        const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: 'POST', headers, body });
        return { status: response.status, text: await response.text() };
      } finally {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
    };
    const gzipped = zlib.gzipSync('{"a":1}');

    it('parses an uncompressed body by default', async function () {
      const res = await post(makeApp(), undefined, '{"a":1}');
      assert.strictEqual(res.status, 200);
      assert.deepStrictEqual(JSON.parse(res.text), { a: 1 });
    });

    it('rejects a gzip body with 415 by default', async function () {
      assert.strictEqual((await post(makeApp(), 'gzip', gzipped)).status, 415);
    });

    it('rejects a gzip body with 415 when inflate is false', async function () {
      assert.strictEqual((await post(makeApp({ inflate: false }), 'gzip', gzipped)).status, 415);
    });

    it('parses a gzip body when inflate is true', async function () {
      const res = await post(makeApp({ inflate: true }), 'gzip', gzipped);
      assert.strictEqual(res.status, 200);
      assert.deepStrictEqual(JSON.parse(res.text), { a: 1 });
    });

    it('rejects a br body with 415 even when inflate is true', async function () {
      assert.strictEqual((await post(makeApp({ inflate: true }), 'br', Buffer.from('{"a":1}'))).status, 415);
    });

    describe('/server router', function () {
      it('answers 415 for a gzip body by default', async function () {
        const res = await post(makeApp(), 'gzip', gzipped, '/server/environment');
        assert.strictEqual(res.status, 415);
        assert.ok(res.text.includes('Unsupported content encoding'), res.text);
      });

      it('still answers 400 for an invalid JSON body', async function () {
        const res = await post(makeApp(), undefined, '{not json', '/server/environment');
        assert.strictEqual(res.status, 400);
        assert.ok(res.text.includes('Invalid JSON'), res.text);
      });
    });
  });
});
