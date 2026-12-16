import path from 'node:path';

export const INVENTORY_PACKAGE = 'ecommerce.inventory.v1';
export const PAYMENTS_PACKAGE = 'ecommerce.payments.v1';

export const INVENTORY_PROTO = 'inventory.proto';
export const PAYMENTS_PROTO = 'payments.proto';

export function getProtoDir(): string {
  return process.env.PROTO_DIR
    ? path.resolve(process.env.PROTO_DIR)
    : path.resolve(__dirname, '..', 'proto');
}

export function protoPath(file: string): string {
  return path.join(getProtoDir(), file);
}

export const GRPC_LOADER_OPTIONS = {
  keepCase: true,
  enums: String,
  defaults: true,
  oneofs: true,
};
