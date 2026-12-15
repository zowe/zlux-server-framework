const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const installApp = require('../../utils/install-app');

describe('install-app plugin identifier validation', () => {
  let tmp;
  let appDir;
  let installDir;

  function writeDefinition(identifier) {
    fs.writeFileSync(path.join(appDir, 'pluginDefinition.json'),
      JSON.stringify({identifier, pluginVersion: '1.0.0'}));
  }

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'install-app-test-'));
    appDir = path.join(tmp, 'app');
    installDir = path.join(tmp, 'plugins');
    fs.mkdirSync(appDir);
    fs.mkdirSync(installDir);
  });

  afterEach(() => {
    fs.rmSync(tmp, {recursive: true, force: true});
  });

  it('accepts ordinary identifiers', () => {
    assert.strictEqual(installApp.isSafeIdentifier('org.zowe.zlux.sample-app_1'), true);
  });

  it('rejects identifiers that are not simple names', () => {
    ['../evil', 'a/b', 'a\\b', '..', 'a..b', '', '.hidden', 'a"b', 'a\nb', 42, undefined]
      .forEach(id => assert.strictEqual(installApp.isSafeIdentifier(id), false, String(id)));
  });

  it('does not register a plugin with an unsafe identifier', () => {
    writeDefinition('../escaped');
    const result = installApp.addToServer(appDir, installDir);
    assert.strictEqual(result.success, false);
    assert.strictEqual(fs.existsSync(path.join(tmp, 'escaped.json')), false);
    assert.deepStrictEqual(fs.readdirSync(installDir), []);
  });

  it('registers a valid plugin with a parseable locator file', (done) => {
    writeDefinition('org.zowe.valid');
    const result = installApp.addToServer(appDir, installDir);
    assert.strictEqual(result.success, true);
    setTimeout(() => {
      const locator = JSON.parse(fs.readFileSync(path.join(installDir, 'org.zowe.valid.json')));
      assert.strictEqual(locator.identifier, 'org.zowe.valid');
      assert.strictEqual(locator.pluginLocation, appDir);
      done();
    }, 200);
  });
});
