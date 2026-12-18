const fs = require('node:fs');
const path = require('node:path');

// Decaid installs one script + manifest. Keep browser syntax out of its plugin runtime.
function buildEditor() {
  const read = file => fs.readFileSync(path.join(__dirname, '../src/graph', file), 'utf8');
  const template = '<template id="graph-template"><style>' + read('editor.css') + '</style>' +
    read('editor.html') + '</template>';
  // The graph uses only local, single-line named imports and exported functions.
  const source = ['calibration', 'interval', 'chart', 'range', 'recorded', 'api', 'editor'].map(name => {
    const code = read(name + '.mjs').replace(/^import \{[^}]+\} from '\.\/\w+\.mjs';$/gm, '')
      .replace(/^export function /gm, 'function ');
    if (/^(import|export) /m.test(code) || /<\/script/i.test(code)) throw Error('Cannot inline ' + name);
    return code;
  }).join('\n');
  return { template, script: 'function openEditor(root, view, done) {\n' + source + '\nstartEditor(root, view, done);\n}' };
}

module.exports = { buildEditor };
