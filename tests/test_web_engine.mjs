// Checks the browser engine (app.js) byte for byte: node tests/test_web_engine.mjs
import fs from 'fs';
import vm from 'vm';
import assert from 'assert/strict';

const root = new URL('..', import.meta.url);
const ctx = { window: {}, document: { addEventListener() {} }, console, TextDecoder, TextEncoder, DataView, Uint8Array, Array, String, Set, parseInt, Math, Error };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(new URL('app.js', root), 'utf8') + ';this.inspectFile=inspectFile;this.processDowngrade=processDowngrade;this.buildIsForYear=buildIsForYear;', ctx);

const asFile = (name, buf) => ({ name, size: buf.length, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length) });
const run = async (name, buf, year, opts = {}) => {
  const item = await ctx.inspectFile(asFile(name, buf));
  return { item, out: Buffer.from(ctx.processDowngrade(item, year, { deepPatch: true, ...opts }).data) };
};

// FFX: must match the known-good 2026 -> 2024 sample exactly
{
  const src = fs.readFileSync(new URL('samples/pixel_source_2026.ffx', root));
  const ref = fs.readFileSync(new URL('samples/pixel_downgraded_2024.ffx', root));
  const { out } = await run('pixel.ffx', src, 2024);
  assert.equal(out.length, src.length, 'FFX size changed');
  assert.ok(out.equals(ref), 'FFX output differs from reference');
}

// AEP: synthetic RIFX/Egg! with high bytes and an XMP string; only the version byte and the year digit may change
{
  const head = Buffer.from([0x00, 0x61, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const body = Buffer.concat([Buffer.from('head'), Buffer.from([0, 0, 0, head.length]), head, Buffer.from([0x80, 0x9f, 0xc3, 0xff]), Buffer.from('<xmp:CreatorTool>Adobe After Effects 2026</xmp:CreatorTool>')]);
  const src = Buffer.concat([Buffer.from('RIFX'), Buffer.alloc(4), Buffer.from('Egg!'), body]);
  src.writeUInt32BE(src.length - 8, 4);
  const { item, out } = await run('p.aep', src, 2023);
  assert.equal(item.detectedYear, 2026);
  assert.equal(out.length, src.length, 'AEP size changed');
  assert.equal(out[12 + 8 + 1], 0x5e, 'AEP version byte not 2023');
  assert.ok(out.includes(Buffer.from('Adobe After Effects 2023')));
  const changed = [...out].map((b, i) => (b !== src[i] ? i : -1)).filter(i => i >= 0);
  assert.equal(changed.length, 2, `expected 2 changed bytes (version byte + last digit of the year), got ${changed.length}`);
}

// AEPX: AE 2021 is v18, not v21
{
  const src = Buffer.from('<?xml version="1.0"?><AfterEffectsProject bva="24.0">x</AfterEffectsProject>');
  const { out } = await run('p.aepx', src, 2021);
  assert.ok(out.toString().includes('bva="18.0"'), out.toString());
}

// AEPX: v18 is AE 2021 when reading too
for (const [version, year] of [['18.4', 2021], ['15.0', 2018], ['24.6', 2024]]) {
  const { item } = await run('p.aepx', Buffer.from(`<?xml version="1.0"?><AfterEffectsProject bva="${version}">`), 2018);
  assert.equal(item.detectedYear, year);
}

// AEPX: metadata text changes only when the switch is on
{
  const src = Buffer.from('<?xml version="1.0"?><AfterEffectsProject bva="26.0">Adobe After Effects 2026');
  assert.ok((await run('p.aepx', src, 2024)).out.toString().endsWith('Adobe After Effects 2024'));
  assert.ok((await run('p.aepx', src, 2024, { deepPatch: false })).out.toString().endsWith('Adobe After Effects 2026'));
}

// Each year offers builds of its own major version, not v(year - 2000)
{
  const builds = vm.runInNewContext(fs.readFileSync(new URL('builds-data.js', root), 'utf8') + ';AE_BUILDS');
  assert.ok(ctx.buildIsForYear('2021, v18.4.6 (Mac)', 2021) && !ctx.buildIsForYear('2021, v18.4.6 (Mac)', 2018));
  for (let year = 2018; year <= 2026; year++) {
    const labels = builds.filter(b => ctx.buildIsForYear(b.version, year)).map(b => b.version);
    assert.ok(labels.length && labels.every(l => l.startsWith(`${year}, `) || l.startsWith(`CC ${year}, `)), `builds offered for ${year}: ${labels}`);
  }
}

console.log('web engine: all checks passed');
