import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { allowedExternalUrl, dashboardOrigin, isAllowedNavigation, maskToken, metadataEntryPoint, samlIdpOrigin } from './navigation';

test('only the exact dashboard origin is allowed', () => {
  assert.equal(isAllowedNavigation('http://127.0.0.1:8473/x', 8473), true);
  assert.equal(isAllowedNavigation('http://127.0.0.1:8473/', 8473), true);
  assert.equal(isAllowedNavigation('http://127.0.0.1:8473/terminal', 8473), true);
  assert.equal(isAllowedNavigation('http://127.0.0.1:8473/login?token=abc', 8473), true);
  assert.equal(isAllowedNavigation('http://127.0.0.1:9000/', 9000), true);
});

test('every other origin is refused', () => {
  for (const raw of [
    'http://127.0.0.1:8474/',
    'http://127.0.0.1/',
    'http://127.0.0.1:80/',
    'http://localhost:8473/',
    'http://127.0.0.1.evil.com:8473/',
    'http://evil.com:8473/',
    'http://evil.com/?http://127.0.0.1:8473/',
    'http://user:pass@127.0.0.1:8473/',
    'http://user@127.0.0.1:8473/',
    'https://127.0.0.1:8473/',
    'http://[::1]:8473/',
    'ws://127.0.0.1:8473/',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/html,hi',
    'about:blank',
    'vigyl://open',
    '',
    'not a url',
  ]) {
    assert.equal(isAllowedNavigation(raw, 8473), false, raw);
  }
});

test('an invalid port allows nothing', () => {
  assert.equal(isAllowedNavigation('http://127.0.0.1:80/', 80), false);
  assert.equal(isAllowedNavigation('http://127.0.0.1:8473/', Number.NaN), false);
  assert.throws(() => dashboardOrigin(70000));
  assert.equal(dashboardOrigin(8473), 'http://127.0.0.1:8473');
});

test('external links: only this repo on GitHub and vigyl.dev, https only', () => {
  assert.equal(allowedExternalUrl('https://github.com/ankithm-113/vigyl'), 'https://github.com/ankithm-113/vigyl');
  assert.equal(allowedExternalUrl('https://github.com/ankithm-113/vigyl/releases'), 'https://github.com/ankithm-113/vigyl/releases');
  assert.equal(allowedExternalUrl('https://vigyl.dev/pricing'), 'https://vigyl.dev/pricing');
  assert.equal(allowedExternalUrl('https://www.vigyl.dev/'), 'https://www.vigyl.dev/');
  assert.equal(allowedExternalUrl('https://VIGYL.dev/docs'), 'https://vigyl.dev/docs');
  for (const raw of [
    'http://vigyl.dev/',
    'https://vigyl.dev.evil.com/',
    'https://evilvigyl.dev/',
    'https://sub.vigyl.dev/',
    'https://vigyl.dev:8443/',
    'https://user@vigyl.dev/',
    'https://github.com/ankithm-113/vigyl-evil',
    'https://github.com/ankithm-113/',
    'https://github.com/someone/vigyl',
    'https://github.com.evil.com/ankithm-113/vigyl',
    'https://gist.github.com/ankithm-113/vigyl',
    'file:///Applications/Calculator.app',
    'javascript:alert(1)',
    'smb://server/share',
    'vigyl://open',
    'not a url',
    42,
  ]) {
    assert.equal(allowedExternalUrl(raw), undefined, String(raw));
  }
});

test('maskToken hides the token and keeps the rest', () => {
  const masked = maskToken('http://127.0.0.1:8473/login?token=SECRETVALUE');
  assert.ok(!masked.includes('SECRETVALUE'));
  assert.ok(masked.startsWith('http://127.0.0.1:8473/login?token='));
  assert.equal(maskToken('http://127.0.0.1:8473/'), 'http://127.0.0.1:8473/');
});

test('SAML: only the configured IdP origin, https, and only while saml is enabled', () => {
  const okta = 'https://dev-1.okta.com';
  const config = {
    saml: { enabled: true, idp: { entry_point: 'https://dev-1.okta.com/app/x/sso/saml', issuer: 'x', cert_file: '/etc/idp.pem' } },
  };
  const noFiles = (): string | undefined => undefined;
  assert.equal(samlIdpOrigin(config, noFiles), okta);
  assert.equal(samlIdpOrigin({ saml: { ...config.saml, enabled: false } }, noFiles), undefined);
  assert.equal(samlIdpOrigin({}, noFiles), undefined);
  assert.equal(samlIdpOrigin({ saml: { enabled: true, idp: { entry_point: 'http://dev-1.okta.com/sso' } } }, noFiles), undefined);
  assert.equal(samlIdpOrigin({ saml: { enabled: true, idp: { entry_point: 'https://u:p@dev-1.okta.com/sso' } } }, noFiles), undefined);

  assert.equal(isAllowedNavigation('https://dev-1.okta.com/app/x/sso/saml?SAMLRequest=abc', 8473, okta), true);
  assert.equal(isAllowedNavigation('https://dev-1.okta.com/signin', 8473, okta), true);
  assert.equal(isAllowedNavigation('http://127.0.0.1:8473/saml/acs', 8473, okta), true);
  for (const raw of [
    'http://dev-1.okta.com/app',
    'https://dev-1.okta.com:8443/app',
    'https://dev-1.okta.com.evil.com/app',
    'https://evil.com/?https://dev-1.okta.com',
    'https://user@dev-1.okta.com/app',
    'https://dev-2.okta.com/app',
    'https://okta.com/',
    'http://localhost:8473/',
  ]) {
    assert.equal(isAllowedNavigation(raw, 8473, okta), false, raw);
  }
  // Without SAML the IdP is as refused as anything else.
  assert.equal(isAllowedNavigation('https://dev-1.okta.com/app', 8473), false);
});

test('SAML: the IdP origin from a metadata file', () => {
  const xml =
    '<md:EntityDescriptor entityID="x"><md:IDPSSODescriptor>' +
    "<md:SingleSignOnService Binding='urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST' Location='https://post.example/sso'/>" +
    '<md:SingleSignOnService Location="https://login.microsoftonline.com/tenant/saml2?a=1&amp;b=2" Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect"/>' +
    '</md:IDPSSODescriptor></md:EntityDescriptor>';
  assert.equal(metadataEntryPoint(xml), 'https://login.microsoftonline.com/tenant/saml2?a=1&b=2');
  const read = (file: string): string | undefined => (file === '/etc/idp.xml' ? xml : undefined);
  assert.equal(samlIdpOrigin({ saml: { enabled: true, idp: { metadata_file: '/etc/idp.xml' } } }, read), 'https://login.microsoftonline.com');
  assert.equal(samlIdpOrigin({ saml: { enabled: true, idp: { metadata_file: 'relative.xml' } } }, read), undefined);
  assert.equal(samlIdpOrigin({ saml: { enabled: true, idp: { metadata_file: '/missing.xml' } } }, read), undefined);
  assert.equal(
    samlIdpOrigin({ saml: { enabled: true, idp: { metadata_file: '/etc/idp.xml' } } }, () => {
      throw new Error('unreadable');
    }),
    undefined,
  );
  assert.equal(metadataEntryPoint('<md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="https://x/"/>'), undefined);
});
