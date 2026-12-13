import 'reflect-metadata';
import { ConfigService } from '@nestjs/config';
import * as argon2 from 'argon2';
import { isEmail } from 'class-validator';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { DatabaseService } from '../src/database/database.service';
import { audit } from '../src/admin/audit';

class InputError extends Error {}

async function prompt() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new InputError('An interactive terminal is required.');
  const operation = process.argv[2];
  if (operation !== 'create' && operation !== 'reset') throw new InputError('Use admin:create or admin:reset.');
  let hidden = false;
  const output = new Writable({
    write(chunk, _encoding, done) {
      if (!hidden) process.stdout.write(chunk);
      done();
    },
  });
  const rl = createInterface({ input: process.stdin, output, terminal: true, historySize: 0 });
  const secret = async (message: string) => {
    process.stdout.write(message);
    hidden = true;
    try {
      return await rl.question('');
    } finally {
      hidden = false;
      process.stdout.write('\n');
    }
  };
  try {
    const name = operation === 'create' ? (await rl.question('Administrator name: ')).trim() : undefined;
    if (name !== undefined && (!name || name.length > 120))
      throw new InputError('Enter a name of 1 to 120 characters.');
    const email = (await rl.question('Administrator email: ')).trim().toLowerCase();
    if (!isEmail(email) || email.length > 254) throw new InputError('Invalid email.');
    const password = await secret('New password (12–128 characters): ');
    if (Array.from(password).length < 12 || Array.from(password).length > 128)
      throw new InputError('Password must contain 12 to 128 characters.');
    if (password !== (await secret('Confirm password: '))) throw new InputError('Passwords did not match.');
    return { name, email, password };
  } finally {
    rl.close();
  }
}

async function main() {
  const { name, email, password } = await prompt();
  const store = new DatabaseService(new ConfigService());
  try {
    const password_hash = await argon2.hash(password, { type: argon2.argon2id });
    await store.db.transaction().execute(async (tx) => {
      const admin =
        name === undefined
          ? await tx
              .updateTable('auth.admin_accounts')
              .set({ password_hash, updated_at: new Date() })
              .where('email', '=', email)
              .returning(['id', 'email', 'name'])
              .executeTakeFirst()
          : await tx
              .insertInto('auth.admin_accounts')
              .values({ name, email, password_hash })
              .onConflict((c) => c.column('email').doNothing())
              .returning(['id', 'email', 'name'])
              .executeTakeFirst();
      if (!admin)
        throw new InputError(
          name === undefined ? 'No administrator with that address.' : 'Administrator already exists.',
        );
      if (name === undefined)
        await tx
          .updateTable('auth.admin_sessions')
          .set({ revoked_at: new Date() })
          .where('admin_id', '=', admin.id)
          .where('revoked_at', 'is', null)
          .execute();
      await audit(tx, name === undefined ? 'admin_password_reset' : 'admin_created', null, undefined, {
        adminId: admin.id,
      });
    });
    console.log(name === undefined ? 'Password reset. All sessions revoked.' : 'Administrator created.');
  } finally {
    await store.onModuleDestroy();
  }
}
main().catch((error: unknown) => {
  console.error(
    error instanceof InputError
      ? error.message
      : 'Administrator operation failed. Check the database configuration and migrations.',
  );
  process.exitCode = 1;
});
