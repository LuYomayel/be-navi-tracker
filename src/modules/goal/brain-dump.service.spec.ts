import { BadRequestException, NotFoundException } from '@nestjs/common';
import { BrainDumpService } from './brain-dump.service';

describe('BrainDumpService', () => {
  let service: BrainDumpService;
  let prisma: any;
  const userId = 'u1';

  beforeEach(() => {
    prisma = {
      brainDumpItem: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn(),
        create: jest.fn().mockImplementation(({ data }) =>
          Promise.resolve({ id: `i-${data.order}`, status: 'inbox', ...data }),
        ),
        update: jest.fn().mockImplementation(({ data }) => Promise.resolve(data)),
        deleteMany: jest.fn(),
      },
      goal: { findFirst: jest.fn() },
    };
    service = new BrainDumpService(prisma);
  });

  describe('add', () => {
    it('crea un item por linea, en orden', async () => {
      const created = await service.add(
        userId,
        'Terminar ingenieria en 5 años\n\n- Recuperar la rodilla\n- Bajar a 78 kg',
      );
      expect(created.map((c: any) => c.content)).toEqual([
        'Terminar ingenieria en 5 años',
        'Recuperar la rodilla',
        'Bajar a 78 kg',
      ]);
      expect(prisma.brainDumpItem.create.mock.calls[2][0].data).toEqual({
        userId,
        content: 'Bajar a 78 kg',
        order: 2,
      });
    });

    it('rechaza texto vacio', async () => {
      await expect(service.add(userId, '  \n ')).rejects.toThrow(BadRequestException);
      expect(prisma.brainDumpItem.create).not.toHaveBeenCalled();
    });
  });

  describe('update', () => {
    beforeEach(() =>
      prisma.brainDumpItem.findFirst.mockResolvedValue({ id: 'i1', userId }),
    );

    it.each(['inbox', 'yes', 'later', 'no'])('clasifica como %s', async (status) => {
      await service.update('i1', userId, { status });
      expect(prisma.brainDumpItem.update.mock.calls[0][0].data).toEqual({ status });
    });

    it('rechaza un estado invalido', async () => {
      await expect(service.update('i1', userId, { status: 'quizas' })).rejects.toThrow(
        BadRequestException,
      );
    });

    it('al nacer un objetivo del item queda vinculado y en "si"', async () => {
      prisma.goal.findFirst.mockResolvedValue({ id: 'g1' });
      await service.update('i1', userId, { goalId: 'g1' });
      expect(prisma.goal.findFirst).toHaveBeenCalledWith({ where: { id: 'g1', userId } });
      expect(prisma.brainDumpItem.update.mock.calls[0][0].data).toEqual({
        status: 'yes',
        goalId: 'g1',
      });
    });

    it('no vincula a un objetivo ajeno', async () => {
      prisma.goal.findFirst.mockResolvedValue(null);
      await expect(service.update('i1', userId, { goalId: 'ajeno' })).rejects.toThrow(
        NotFoundException,
      );
    });

    it('edita el texto y no lo deja vacio', async () => {
      await service.update('i1', userId, { content: '  Aprender ingles  ' });
      expect(prisma.brainDumpItem.update.mock.calls[0][0].data).toEqual({
        content: 'Aprender ingles',
      });
      await expect(service.update('i1', userId, { content: ' ' })).rejects.toThrow(
        BadRequestException,
      );
    });

    it('404 si el item no es del usuario', async () => {
      prisma.brainDumpItem.findFirst.mockResolvedValue(null);
      await expect(service.update('x', userId, { status: 'no' })).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('remove', () => {
    it('borra chequeando dueño', async () => {
      prisma.brainDumpItem.deleteMany.mockResolvedValue({ count: 1 });
      await service.remove('i1', userId);
      expect(prisma.brainDumpItem.deleteMany).toHaveBeenCalledWith({
        where: { id: 'i1', userId },
      });
    });

    it('404 si no existe', async () => {
      prisma.brainDumpItem.deleteMany.mockResolvedValue({ count: 0 });
      await expect(service.remove('x', userId)).rejects.toThrow(NotFoundException);
    });
  });
});
