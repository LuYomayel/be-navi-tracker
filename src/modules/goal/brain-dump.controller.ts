import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Put,
  Req,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { BrainDumpService } from './brain-dump.service';

@Controller('brain-dump')
@UseGuards(JwtAuthGuard)
export class BrainDumpController {
  constructor(private readonly dump: BrainDumpService) {}

  @Get()
  async list(@Req() req: any) {
    return { success: true, data: await this.dump.list(req.user.userId) };
  }

  @Post()
  async add(@Req() req: any, @Body() body: any) {
    return {
      success: true,
      data: await this.dump.add(req.user.userId, body?.text ?? ''),
    };
  }

  @Put(':id')
  async update(@Req() req: any, @Param('id') id: string, @Body() body: any) {
    return {
      success: true,
      data: await this.dump.update(id, req.user.userId, body ?? {}),
    };
  }

  @Delete(':id')
  async remove(@Req() req: any, @Param('id') id: string) {
    return { success: true, data: await this.dump.remove(id, req.user.userId) };
  }
}
