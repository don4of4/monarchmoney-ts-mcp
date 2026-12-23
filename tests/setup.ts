import { jest } from '@jest/globals';

// ES modules do not get the `jest` global, and the tests here use it.
(globalThis as any).jest = jest;

jest.setTimeout(10000);
