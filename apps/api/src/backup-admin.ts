import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

async function readJson(path: string) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

export function backupAdmin(directory?: string) {
  const router = Router();
  router.use((_req, res, next) => {
    if (!directory)
      return res
        .status(503)
        .json({ error: '서버 백업 작업이 설정되지 않았습니다.' });
    next();
  });
  const policy = join(directory ?? '', 'policy.json');
  router.get('/', async (_req, res) => {
    const settings = (await readJson(policy)) ?? {
      enabled: false,
      frequency: 'daily',
      weekday: 1,
      time: '03:00',
    };
    res.json({
      settings: { retentionDays: 14, ...settings },
      archives: await readJson(join(directory!, 'status', 'archives.json')),
      status: await readJson(join(directory!, 'status', 'latest.json')),
    });
  });
  router.post('/', async (req, res) => {
    const { enabled, frequency, weekday, time } = req.body ?? {};
    if (
      typeof enabled !== 'boolean' ||
      !['daily', 'weekly'].includes(frequency) ||
      !Number.isInteger(weekday) ||
      weekday < 0 ||
      weekday > 6 ||
      typeof time !== 'string' ||
      !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)
    ) {
      return res.status(400).json({ error: '백업 주기와 시각을 확인하세요.' });
    }
    const previous = await readJson(policy);
    const retentionDays =
      req.body.retentionDays === undefined
        ? (previous?.retentionDays ?? 14)
        : req.body.retentionDays;
    if (
      !Number.isInteger(retentionDays) ||
      retentionDays < 1 ||
      retentionDays > 365
    )
      return res
        .status(400)
        .json({ error: '보관 기간은 1~365 사이의 정수로 입력하세요.' });
    const sameSchedule =
      previous?.enabled === enabled &&
      previous.frequency === frequency &&
      previous.weekday === weekday &&
      previous.time === time;
    const tmp = policy + '.' + randomUUID();
    await writeFile(
      tmp,
      JSON.stringify({
        enabled,
        frequency,
        weekday,
        time,
        retentionDays,
        changedAt: sameSchedule ? previous.changedAt : new Date().toISOString(),
      }),
      { mode: 0o600 },
    );
    await rename(tmp, policy);
    res.sendStatus(204);
  });
  router.post('/delete', async (req, res) => {
    const { name, confirmation } = req.body ?? {};
    if (
      typeof name !== 'string' ||
      !/^cibo-\d{8}T\d{6}Z\.tar\.gz\.age$/.test(name) ||
      confirmation !== name
    )
      return res
        .status(400)
        .json({ error: '삭제할 백업 파일명을 정확히 입력하세요.' });
    const inventory = await readJson(
      join(directory!, 'status', 'archives.json'),
    );
    if (!inventory?.files.some((file: { name: string }) => file.name === name))
      return res
        .status(404)
        .json({ error: '백업 목록에서 파일을 찾을 수 없습니다.' });
    try {
      await writeFile(join(directory!, 'delete-' + name), '', {
        flag: 'wx',
        mode: 0o600,
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    res.status(202).json({ queued: true });
  });
  router.post('/run', async (_req, res) => {
    try {
      await writeFile(join(directory!, 'requested'), '', {
        flag: 'wx',
        mode: 0o600,
      });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    res.sendStatus(204);
  });
  return router;
}
