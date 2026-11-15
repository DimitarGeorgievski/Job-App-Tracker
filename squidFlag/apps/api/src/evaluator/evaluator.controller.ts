import {
  Controller,
  Post,
  Body,
  Query,
  HttpCode,
  HttpStatus,
  BadRequestException,
} from '@nestjs/common';
import { EvaluatorService } from './evaluator.service';
import {
  evaluationRequestSchema,
  type EvaluationResult,
} from '@squidflag/contracts';

@Controller()
export class EvaluatorController {
  constructor(private readonly evaluatorService: EvaluatorService) {}

  @Post('v1/evaluate')
  @HttpCode(HttpStatus.OK)
  async evaluate(
    @Body() body: unknown,
    @Query('envId') envId: string,
  ): Promise<EvaluationResult> {
    const parsedBody = evaluationRequestSchema.safeParse(body);

    if (!parsedBody.success) {
      throw new BadRequestException(parsedBody.error.issues);
    }

    return this.evaluatorService.evaluate(
      parsedBody.data.flagKey,
      parsedBody.data.context,
      envId,
    );
  }
}
