import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../config/prisma.service';
import { splitDump } from './goal-progress';

export const DUMP_STATUSES = ['inbox', 'yes', 'later', 'no'] as const;

/**
 * Descarga: todo lo que quiero, por escrito y sin filtro. Cada linea es un
 * item que despues se clasifica: si (se vuelve objetivo), mas adelante, o no.
 * "No" no borra: queda guardado como decision tomada.
 */
@Injectable()
export class BrainDumpService {
  constructor(private prisma: PrismaService) {}

  async list(userId: string) {
    return this.prisma.brainDumpItem.findMany({
      where: { userId },
      include: { goal: { select: { id: true, name: true, emoji: true } } },
      orderBy: [{ createdAt: 'desc' }, { order: 'asc' }],
    });
  }

  /** Guarda el texto: un item por linea. Devuelve los items creados. */
  async add(userId: string, text: string) {
    const lines = splitDump(text);
    if (lines.length === 0)
      throw new BadRequestException('No hay nada escrito para guardar');

    const created = [];
    for (let i = 0; i < lines.length; i++) {
      created.push(
        await this.prisma.brainDumpItem.create({
          data: { userId, content: lines[i], order: i },
        }),
      );
    }
    return created;
  }

  async update(
    id: string,
    userId: string,
    data: { content?: string; status?: string; goalId?: string | null },
  ) {
    const item = await this.prisma.brainDumpItem.findFirst({
      where: { id, userId },
    });
    if (!item) throw new NotFoundException('Item no encontrado');

    const updateData: any = {};
    if (data.content !== undefined) {
      const content = String(data.content).trim();
      if (!content) throw new BadRequestException('El item no puede quedar vacio');
      updateData.content = content;
    }
    if (data.status !== undefined) {
      if (!DUMP_STATUSES.includes(data.status as any))
        throw new BadRequestException(`Estado invalido: ${data.status}`);
      updateData.status = data.status;
    }
    if (data.goalId !== undefined) {
      if (data.goalId) {
        const goal = await this.prisma.goal.findFirst({
          where: { id: data.goalId, userId },
        });
        if (!goal) throw new NotFoundException('Objetivo no encontrado');
        // Naciendo un objetivo de este item, queda clasificado como "si".
        updateData.status = 'yes';
      }
      updateData.goalId = data.goalId || null;
    }

    return this.prisma.brainDumpItem.update({
      where: { id },
      data: updateData,
      include: { goal: { select: { id: true, name: true, emoji: true } } },
    });
  }

  async remove(id: string, userId: string) {
    const res = await this.prisma.brainDumpItem.deleteMany({
      where: { id, userId },
    });
    if (res.count === 0) throw new NotFoundException('Item no encontrado');
    return { deleted: true };
  }
}
