import { createFileBackend } from 'defuss-dbsonl/server';
import { createVfs } from '../../src/index.ts';
const [root, action] = process.argv.slice(2);
const backend = await createFileBackend(root, { scanWorkers: 0 });
const sync = backend.coordinator.syncDirectory.bind(backend.coordinator);
let killOnPublication = false;
backend.coordinator.syncDirectory = async () => {
  await sync();
  if (killOnPublication) process.kill(process.pid, 'SIGKILL');
};
try {
  const v = await createVfs({ backend });
  if (action === 'busy') {
    await v.close();
    process.exitCode = 4;
  } else if (action === 'before') {
    killOnPublication = true;
    await v.writeFile('key', 'unpublished');
  } else if (action === 'after') {
    await v.writeFile('key', 'committed');
    process.kill(process.pid, 'SIGKILL');
  } else if (action === 'verify') {
    console.log(await v.readFile('key', 'utf8'));
    await v.close();
  }
} catch (e) {
  if (action === 'busy' && (e as NodeJS.ErrnoException).code === 'EBUSY')
    process.exitCode = 0;
  else throw e;
}
