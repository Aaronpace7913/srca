// Export the same EJS view for the GitHub Pages demo.
const path = require('node:path');
const { writeFile } = require('node:fs/promises');
const ejs = require('ejs');
const app = require('../../index');

async function buildDemo() {
  const html = await ejs.renderFile(path.join(app.get('views'), 'index.ejs'), app.locals);
  await writeFile(path.join(__dirname, '../../index.html'), html);
}

buildDemo().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
