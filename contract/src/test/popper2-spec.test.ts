// Copyright (C) Shielded Technologies
// SPDX-License-Identifier: Apache-2.0

/**
 * popper-audit-2: the specs say what the compiled contracts are, and this checks it.
 *
 * The contract is the source of truth ("code is king"); the docs follow it. The audit found
 * docs/table-interface.md naming a `playerMove` without its sixth parameter, a `settle(seed, ...)`
 * the contract no longer has, and ledger fields (`seedCommitment`, `revealedSeed`) from the
 * scheme the blind VRF replaced -- and docs/backgammon.md giving a constructor argument
 * (`seedCommit`) Backgammon dropped with two-player dice. Nothing failed when they went stale.
 * These tests make the next drift fail instead:
 *
 *   - every exported circuit of the table has a `### \`name(params)\`` heading in
 *     table-interface.md, with exactly the compiled parameter names in order;
 *   - every ledger field table-interface.md section 8 tells a client to read exists in the
 *     compiled contract;
 *   - both docs give the constructor's argument order, and every Backgammon circuit call
 *     backgammon.md shows has the compiled arity.
 *
 * Reads the compiler's own contract-info.json, so it needs `npm run compact` (or compact:fast)
 * first, like every other test here.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';

const read = (rel: string): string => fs.readFileSync(new URL(rel, import.meta.url), 'utf8');

interface Circuit {
  name: string;
  pure: boolean;
  arguments: { name: string }[];
}
interface ContractInfo {
  circuits: Circuit[];
  ledger: { name: string }[];
}

const info = (contract: string): ContractInfo =>
  JSON.parse(read(`../managed/${contract}/compiler/contract-info.json`)) as ContractInfo;

/** The exported impure circuits: the ones a transaction calls. */
const exported = (c: ContractInfo): Map<string, string[]> =>
  new Map(c.circuits.filter((x) => !x.pure).map((x) => [x.name, x.arguments.map((a) => a.name)]));

/** `a: T, b, c: Vector<5, Boolean>` -> ['a', 'b', 'c'] (commas inside <> do not split). */
function paramNames(list: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of list) {
    if (ch === '<') depth++;
    if (ch === '>') depth--;
    if (ch === ',' && depth === 0) {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  if (cur.trim() !== '') out.push(cur);
  return out.map((p) => p.split(':')[0]!.trim()).filter((p) => p !== '');
}

/** The text of one `## n.` section of a markdown file. */
function section(md: string, heading: RegExp): string {
  const lines = md.split('\n');
  const start = lines.findIndex((l) => heading.test(l));
  assert.ok(start >= 0, `no section matching ${heading}`);
  const end = lines.findIndex((l, i) => i > start && /^## /.test(l));
  return lines.slice(start, end < 0 ? undefined : end).join('\n');
}

describe('popper-audit-2: docs/table-interface.md matches the compiled table', () => {
  const md = read('../../../docs/table-interface.md');
  const table = info('table');
  const circuits = exported(table);

  it('documents every exported circuit, with its compiled parameters in order', () => {
    const documented = new Map<string, string[]>();
    for (const m of md.matchAll(/^### `(\w+)\(([^)]*)\)/gm))
      documented.set(m[1]!, paramNames(m[2]!));
    const wrong: string[] = [];
    for (const [name, args] of circuits) {
      const doc = documented.get(name);
      if (!doc) wrong.push(`${name}: no heading`);
      else if (doc.join(',') !== args.join(','))
        wrong.push(`${name}: doc (${doc.join(', ')}) vs contract (${args.join(', ')})`);
    }
    assert.deepEqual(wrong, [], wrong.join('\n'));
  });

  it("gives the constructor's argument order", () => {
    const doc = /Argument order:\s*`\(([^)]*)\)`/.exec(md);
    assert.ok(doc, 'table-interface.md states the constructor argument order');
    const ctor = /^constructor\(([^)]*)\)/m.exec(read('../table.compact'));
    assert.ok(ctor, 'table.compact has a constructor');
    assert.deepEqual(paramNames(doc[1]!), paramNames(ctor[1]!));
  });

  it('names only ledger fields the contract has (section 8)', () => {
    const fields = new Set(table.ledger.map((l) => l.name));
    const s8 = section(md, /^## 8\. /);
    // Field names: backticked identifiers in the sealed-config paragraph and the first column of
    // the two tables. Struct members (`addr`, `scores[13]`) live in later columns and are skipped.
    const named = new Set<string>();
    const sealed = s8.split('### Sealed configuration')[1]!.split('### Table state')[0]!;
    for (const m of sealed.matchAll(/`([a-zA-Z]\w*)`/g)) {
      if (!/^(join|inviteCommitment)$/.test(m[1]!)) named.add(m[1]!);
    }
    for (const m of s8.matchAll(/^\| `(\w+)`/gm)) named.add(m[1]!);
    const missing = [...named].filter((f) => !fields.has(f));
    assert.deepEqual(
      missing,
      [],
      `section 8 names fields the contract lacks: ${missing.join(', ')}`,
    );
  });
});

describe('popper-audit-2: docs/backgammon.md matches the compiled Backgammon table', () => {
  const md = read('../../../docs/backgammon.md');
  const bg = info('backgammon');
  const circuits = exported(bg);

  it("gives the constructor's argument order", () => {
    const doc = /Argument order: `\(([^)]*)\)`/.exec(md);
    assert.ok(doc, 'backgammon.md states the constructor argument order');
    const src = read('../backgammon.compact');
    const ctor = /^constructor\(([^)]*)\)/m.exec(src);
    assert.ok(ctor, 'backgammon.compact has a constructor');
    assert.deepEqual(paramNames(doc[1]!), paramNames(ctor[1]!));
  });

  it('shows every circuit call with its compiled arity', () => {
    const wrong: string[] = [];
    for (const m of md.matchAll(/`(\w+)\(([^)`]*)\)`/g)) {
      const args = circuits.get(m[1]!);
      if (!args) continue;
      const n = paramNames(m[2]!).length;
      if (n !== args.length)
        wrong.push(`${m[0]}: ${n} arguments, the contract takes ${args.length}`);
    }
    assert.deepEqual(wrong, [], wrong.join('\n'));
  });
});
