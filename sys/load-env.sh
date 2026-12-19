#!/bin/bash

# Read dotenv values without executing the configuration as shell code.
node --input-type=module - "$ENV_FILE" > "$STAGE/env-values" <<'JS'
import fs from 'node:fs';
import dotenv from 'dotenv';

const values = dotenv.parse(fs.readFileSync(process.argv[2]));
for (const [key, value] of Object.entries(values)) {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key) || value.includes('\0')) {
    throw new Error(`Invalid environment variable: ${key}`);
  }
  process.stdout.write(`${key}\0${process.env[key] ?? value}\0`);
}
JS
while IFS= read -r -d '' key && IFS= read -r -d '' value; do
    export "$key=$value"
done < "$STAGE/env-values"
