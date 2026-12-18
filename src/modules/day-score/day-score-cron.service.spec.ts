import { DayScoreCronService } from './day-score-cron.service';
import { shiftDate } from './day-score.service';
import { getLocalDateString } from '../../common/utils/date.utils';

describe('DayScoreCronService', () => {
  const yesterday = shiftDate(getLocalDateString(), -1);

  it('recalcula ayer para cada usuario con score, y sigue si uno falla', async () => {
    const prisma = {
      dayScore: {
        findMany: jest.fn().mockResolvedValue([{ userId: 'a' }, { userId: 'b' }]),
      },
    };
    const dayScore = {
      calculate: jest.fn().mockRejectedValueOnce(new Error('x')).mockResolvedValue({}),
    };
    const cron = new DayScoreCronService(prisma as any, dayScore as any);
    jest.spyOn((cron as any).logger, 'error').mockImplementation(() => undefined);

    await cron.closeYesterday();

    expect(prisma.dayScore.findMany).toHaveBeenCalledWith({
      where: { date: yesterday },
      select: { userId: true },
    });
    expect(dayScore.calculate.mock.calls).toEqual([
      ['a', yesterday],
      ['b', yesterday],
    ]);
  });

  it('shiftDate cruza meses y anios', () => {
    expect(shiftDate('2027-01-01', -1)).toBe('2026-12-31');
    expect(shiftDate('2026-02-28', 1)).toBe('2026-03-01');
  });
});
