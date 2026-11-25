import {
  Controller,
  Post,
  Body,
  Query,
  HttpCode,
  HttpStatus,
  BadRequestException,
  Headers,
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
    @Headers('authorization') authorization: string | undefined,
  ): Promise<EvaluationResult> {
    const parsedBody = evaluationRequestSchema.safeParse(body);

    if (!parsedBody.success) {
      throw new BadRequestException(parsedBody.error.issues);
    }

    return this.evaluatorService.evaluateAuthenticated(
      parsedBody.data.flagKey,
      parsedBody.data.context,
      envId,
      authorization,
    );
  }
}
