const nodeFetch = require('node-fetch');

// Jest 27 的 node 环境没有 Node 22 的 fetch 全局对象，直播请求和 NextRequest 会用到它们。
if (typeof global.Headers === 'undefined') {
  global.Headers = nodeFetch.Headers;
}
if (typeof global.Request === 'undefined') {
  global.Request = nodeFetch.Request;
}
if (typeof global.Response === 'undefined') {
  global.Response = nodeFetch.Response;
}

import '@testing-library/jest-dom/extend-expect';

// Allow router mocks.
// eslint-disable-next-line no-undef
jest.mock('next/router', () => require('next-router-mock'));
