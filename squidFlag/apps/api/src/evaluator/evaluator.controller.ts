import {
  Controller,
  Post,
  Body,
  Query,
  HttpCode,
  HttpStatus,
  BadRequestException,
  Headers,
  Res,
} from '@nestjs/common';
import { FastifyReply } from 'fastify';
import { EvaluatorService } from './evaluator.service';
import {
  evaluationRequestSchema,
  type EvaluationResult,
} from '@squidflag/contracts';

const MAX_CONTEXT_KEYS = 20;
const MAX_CONTEXT_SIZE_BYTES = 5 * 1024;

function validateContext(
  context: unknown,
): asserts context is Record<string, unknown> {
  if (typeof context !== 'object' || context === null) {
    throw new BadRequestException('Context must be an object');
  }
  if (Object.keys(context).length > MAX_CONTEXT_KEYS) {
    throw new BadRequestException(
      `Context must not exceed ${MAX_CONTEXT_KEYS} keys`,
    );
  }
  const serialized = JSON.stringify(context);
  if (serialized.length > MAX_CONTEXT_SIZE_BYTES) {
    throw new BadRequestException(
      `Context serialized size must not exceed ${MAX_CONTEXT_SIZE_BYTES} bytes`,
    );
  }
}

function badRequest(code: string, message: string) {
  throw new BadRequestException({ message, code });
}

@Controller()
export class EvaluatorController {
  constructor(private readonly evaluatorService: EvaluatorService) {}

  @Post('v1/evaluate')
  @HttpCode(HttpStatus.OK)
  async evaluate(
    @Body() body: unknown,
    @Query('envId') envId: string,
    @Headers('authorization') authorization: string | undefined,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<EvaluationResult> {
    const parsedBody = evaluationRequestSchema.safeParse(body);

    if (!parsedBody.success) {
      badRequest('INVALID_REQUEST', 'Invalid request body');
    }

    if (!envId || envId.trim() === '') {
      badRequest('INVALID_REQUEST', 'Environment ID is required');
    }

    const data = parsedBody.data!;
    validateContext(data.context);

    const { evaluationResult, rateLimitInfo } =
      await this.evaluatorService.evaluateAuthenticated(
        data.flagKey,
        data.context,
        envId,
        authorization,
      );

    res.header('X-RateLimit-Limit', String(rateLimitInfo.limit));
    res.header('X-RateLimit-Remaining', String(rateLimitInfo.remaining));
    res.header('X-RateLimit-Reset', String(rateLimitInfo.resetAt));

    return evaluationResult;
  }
}
