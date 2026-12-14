import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

test('request handlers leave schema maintenance to the operator', () => {
  function scan(dir: string): string[] {
    return readdirSync(dir,{withFileTypes:true}).flatMap(entry => {
      const file = join(dir, entry.name);
      if (entry.isDirectory()) return file === join('src','db') ? [] : scan(file);
      if (!file.endsWith('.ts')) return [];
      return /\b(?:CREATE|ALTER|DROP|TRUNCATE|GRANT|REVOKE)\s+(?:TABLE|INDEX|SCHEMA|ROLE|SEQUENCE|FUNCTION|TRIGGER|EXTENSION)\b/i.test(readFileSync(file,'utf8')) ? [file] : [];
    });
  }
  assert.deepEqual(scan('src'), []);
});
