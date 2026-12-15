/*
  This program and the accompanying materials are
  made available under the terms of the Eclipse Public License v2.0 which accompanies
  this distribution, and is available at https://www.eclipse.org/legal/epl-v20.html

  SPDX-License-Identifier: EPL-2.0
  Copyright Contributors to the Zowe Project.
*/

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const express = require('express');
require('../../lib/util');
const configService = require('../../plugins/config/lib/configService');

describe('config service resource names', function () {
  const pluginId = 'org.zowe.vartest';
  let tempDir;
  let server;

  before(async function () {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zlux-config-test-'));
    for (const dir of ['product', 'site', 'instance', 'users']) {
      fs.mkdirSync(path.join(tempDir, dir));
    }
    const logger = global.COM_RS_COMMON_LOGGER.makeComponentLogger('_zsf.test.config');
    const router = await configService.configRouter({
      serviceDefinition: { name: 'data' },
      logger,
      makeSublogger: name => global.COM_RS_COMMON_LOGGER.makeComponentLogger('_zsf.test.config.' + name),
      addBodyParseMiddleware: () => {},
      plugin: {
        server: {
          config: {
            user: {
              productDir: path.join(tempDir, 'product'),
              siteDir: path.join(tempDir, 'site'),
              instanceDir: path.join(tempDir, 'instance'),
              usersDir: path.join(tempDir, 'users'),
              dataserviceAuthentication: { rbac: false }
            },
            app: { productCode: 'XXX' }
          },
          state: {
            pluginMap: {
              [pluginId]: {
                location: path.join(tempDir, 'product'),
                configurationData: { resources: { notes: { variable: true, aggregationPolicy: 'override' } } }
              }
            }
          }
        }
      }
    });
    const app = express();
    app.use((req, res, next) => { req.username = 'TESTUSER'; next(); });
    app.use(router);
    server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  });

  after(async function () {
    if (server) await new Promise(resolve => server.close(resolve));
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function request(method, resource, name = 'foo.json') {
    return new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port: server.address().port,
        path: `/${pluginId}/user/${resource}?name=${name}`,
        method,
        headers: { 'Content-Type': 'application/json' }
      }, res => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, body }));
      });
      req.on('error', reject);
      req.end(method === 'PUT' ? '{"written":true}' : undefined);
    });
  }

  it('continues to read and write an ordinary variable resource', async function () {
    assert.strictEqual((await request('PUT', 'x')).status, 201);
    const response = await request('GET', 'x');
    assert.strictEqual(response.status, 200);
    assert.ok(response.body.includes('written'));
  });

  for (const method of ['GET', 'PUT', 'DELETE']) {
    it(`rejects ${method} for a resource containing an encoded slash`, async function () {
      const resource = encodeURIComponent('x/../../../../../../outside');
      const response = await request(method, resource);
      assert.strictEqual(response.status, 400);
    });
  }

  it('rejects a parent-directory resource name', async function () {
    assert.strictEqual((await request('PUT', '%2E%2E')).status, 400);
  });
});
