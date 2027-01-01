import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import Ajv from 'ajv';
import { extractWinDbgAnalysisPackage } from '../shared/windbgApiClient.js';
import { mapStructuredSignalToReport, parseWinDbgOutput } from '../shared/windbgReportFields.js';

// contracts/windbg is a copy of what the analysis server promises (README.md there).
// The server's own tests prove it produces these signals; these prove the site reads them.
const contract = path => JSON.parse(readFileSync(new URL(`../contracts/windbg/${path}`, import.meta.url), 'utf8'));
const names = readdirSync(new URL('../contracts/windbg/examples/', import.meta.url)).map(file => file.replace('.json', ''));
const validate = new Ajv().compile(contract('windbg-crash-signal-v1.schema.json'));
const job = ({ input, signal }) => ({
  result: {
    ...input,
    stdout: Object.values(input.sections).join('\n'),
    ai_signal: signal
  }
});

const REPORTS = {
  'kernel-minidump': {
    code: '0xA',
    processName: 'Example App.exe',
    windowsVersion: 'Windows 7 Kernel Version 7601',
    faultAddress: '0000000000000054',
    firstFrame: { address: 'fffff880`0d158418', module: 'nt', function: 'KeBugCheckEx', offset: undefined },
    culprit: 'termdd'
  },
  'user-many-threads': {
    code: undefined,
    processName: 'ExampleApp.exe',
    windowsVersion: 'Windows 8 Version 9200',
    faultAddress: undefined,
    secondFrame: { address: '03acff6c', module: 'ExampleApp', function: undefined, offset: '0xe7325' },
    culprit: undefined
  }
};

test('every contract example has an expected report', () => {
  assert.deepEqual(names.sort(), Object.keys(REPORTS).sort());
});

for (const name of names) {
  const example = contract(`examples/${name}.json`);

  test(`contract ${name}: the signal reaches the AI unchanged`, () => {
    assert.ok(validate(example.signal), JSON.stringify(validate.errors));
    assert.deepEqual(extractWinDbgAnalysisPackage(job(example)).structured, example.signal);
  });

  test(`contract ${name}: the report shows its facts`, () => {
    const expected = REPORTS[name];
    const report = mapStructuredSignalToReport(example.signal);
    assert.equal(report.bugCheck?.code, expected.code);
    assert.equal(report.systemInfo.processName, expected.processName);
    assert.equal(report.systemInfo.windowsVersion, expected.windowsVersion);
    assert.equal(report.faultAddress, expected.faultAddress);
    if (expected.firstFrame) assert.deepEqual(report.callStack[0], expected.firstFrame);
    if (expected.secondFrame) assert.deepEqual(report.callStack[1], expected.secondFrame);
    assert.equal(report.loadedModules?.find(module => module.isCulprit)?.name, expected.culprit);
  });
}

test('the text parser takes the fault address, not the one cdb could not read', () => {
  const { sections } = contract('examples/kernel-minidump.json').input;
  const analyze = Object.entries(sections).find(([step]) => step.endsWith('analyze_v'))[1];
  assert.match(analyze, /READ_ADDRESS: fffff80017aa9300: Unable to get/);
  assert.equal(parseWinDbgOutput(analyze).faultAddress, '0000000000000054');
  assert.equal(parseWinDbgOutput('READ_ADDRESS: fffff80017aa9300: Unable to get MiVisibleState\n\n').faultAddress, undefined);
});
