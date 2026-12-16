import { Body, Controller, Post, Res } from '@nestjs/common';
import { CheckoutOutcome, CheckoutService } from './checkout.service';

interface StatusResponse {
  status(code: number): unknown;
}

@Controller()
export class CheckoutController {
  constructor(private readonly checkoutService: CheckoutService) {}

  @Post('/api/checkout')
  async checkout(
    @Body() body: unknown,
    @Res({ passthrough: true }) response: StatusResponse,
  ): Promise<CheckoutOutcome['body']> {
    const outcome = await this.checkoutService.checkout(body);
    response.status(outcome.httpStatus);
    return outcome.body;
  }
}
