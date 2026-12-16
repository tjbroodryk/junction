import type { ExecutionContext } from '@nestjs/common';
import { Injectable } from '@nestjs/common';
import { asShapeRef, readWire, type ShapeRef } from './wire.decorator.js';

/**
 * How a service says which wire shapes a route deals in.
 *
 * A port because a service may already be saying it some other way, through
 * metadata of its own; it then supplies a resolver that reads that instead.
 * The default is `@Wire`, the decorator below.
 */
export interface ShapeResolver {
  accepts(context: ExecutionContext): ShapeRef | null;
  returns(context: ExecutionContext): ShapeRef | null;
}

export const SHAPE_RESOLVER = Symbol('ShapeResolver');

/** Reads the `@Wire` decorator. The default. */
@Injectable()
export class WireShapeResolver implements ShapeResolver {
  accepts(context: ExecutionContext): ShapeRef | null {
    return asShapeRef(readWire(context.getHandler())?.accepts);
  }

  returns(context: ExecutionContext): ShapeRef | null {
    return asShapeRef(readWire(context.getHandler())?.returns);
  }
}
