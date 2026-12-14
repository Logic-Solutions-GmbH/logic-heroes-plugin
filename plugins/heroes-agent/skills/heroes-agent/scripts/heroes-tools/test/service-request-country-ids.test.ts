import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { resolveTransportOrderContractPaths } from '../transport-order-contract.ts';

const toolsDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const fixtures = join(toolsDir, 'test', 'fixtures', 'service-request-v3');
const hasXmllint = spawnSync('xmllint', ['--version'], { encoding: 'utf8' }).status === 0;

function validate(xmlPath: string) {
  const { xsdPath } = resolveTransportOrderContractPaths(toolsDir);
  return spawnSync('xmllint', ['--noout', '--schema', xsdPath, xmlPath], { encoding: 'utf8' });
}

function schemaSequence(): string[] {
  const { xsdPath } = resolveTransportOrderContractPaths(toolsDir);
  const xsd = readFileSync(xsdPath, 'utf8');
  const booking = xsd.slice(xsd.indexOf('name="BookingType"'));
  return [...booking.slice(0, booking.indexOf('</xs:sequence>')).matchAll(/<xs:element name="([^"]+)" type="([^"]+)" minOccurs="(\d)"/g)]
    .map((m) => m[1] + ':' + m[2] + ':' + m[3]);
}

test('BookingType lists optional integer OriginCountryId and DestinationCountryId, each before its country name', () => {
  const seq = schemaSequence();
  const at = (name: string) => seq.findIndex((e) => e.startsWith(name + ':'));
  assert.ok(seq.includes('OriginCountryId:xs:integer:0'), seq.join(' '));
  assert.ok(seq.includes('DestinationCountryId:xs:integer:0'), seq.join(' '));
  assert.equal(at('OriginCountryId') + 1, at('OriginCountry'));
  assert.equal(at('DestinationCountryId') + 1, at('DestinationCountry'));
  assert.equal(at('OperationType') + 1, at('OriginCountryId'));
});

test('Holcim SI2611.3 and SI2611.4 ServiceRequest files with country IDs validate', { skip: !hasXmllint && 'xmllint not installed' }, () => {
  for (const name of ['holcim-si2611.3.xml', 'holcim-si2611.4.xml']) {
    const path = join(fixtures, name);
    assert.match(readFileSync(path, 'utf8'), /<OriginCountryId>\d+<\/OriginCountryId>/);
    const result = validate(path);
    assert.equal(result.status, 0, name + ': ' + (result.stderr || result.stdout));
  }
});

test('a non-integer country ID is rejected', { skip: !hasXmllint && 'xmllint not installed' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'sr-country-id-'));
  const bad = join(dir, 'bad.xml');
  writeFileSync(bad, readFileSync(join(fixtures, 'holcim-si2611.3.xml'), 'utf8').replace('<OriginCountryId>56</OriginCountryId>', '<OriginCountryId>DE</OriginCountryId>'));
  assert.notEqual(validate(bad).status, 0);
});

test('a Booking without country IDs still validates (bundled example)', { skip: !hasXmllint && 'xmllint not installed' }, () => {
  const { examplePath } = resolveTransportOrderContractPaths(toolsDir);
  assert.equal(validate(examplePath).status, 0);
});
