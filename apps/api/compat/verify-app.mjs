import { driveRouter } from '../src/drive.ts';
import { tree } from '../src/drive-reads.ts';
import { checkRestored } from '../../../scripts/recovery/verify-app.mjs';

export async function verifyApp(db, s3, bucket, manifest, resolveStorage) {
  return checkRestored(db, manifest, tree, user => [user.doc_space_idntfr], 0, (app, origin) => {
    app.use(
      '/api',
      driveRouter({
        origin,
        db,
        s3,
        bucket,
        resolveStorage,
        clientId: 'rehearsal',
        masterSubject: '',
        verify: async () => {
          throw Error('Offline rehearsal');
        },
      }),
    );
  });
}
