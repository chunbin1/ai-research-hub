import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  PRESETS,
  getPreset,
  isPrivateAddress,
  validateBaseURLSyntax,
  assertPublicBaseURL,
  BaseURLRejectedError,
} from './providerPresets.ts'

test('预置表:含 custom,id 唯一,非 custom 的 openai 项都带 baseURL', () => {
  const ids = PRESETS.map(p => p.id)
  assert.equal(new Set(ids).size, ids.length)
  assert.ok(ids.includes('custom'))
  assert.ok(ids.includes('zhipu'))
  assert.ok(ids.includes('anthropic'))
  for (const p of PRESETS) {
    if (p.id === 'custom') { assert.equal(p.custom, true); continue }
    if (p.kind === 'openai') assert.ok(p.baseURL, `${p.id} 缺 baseURL`)
  }
})

test('getPreset:命中返回,未命中返回 null', () => {
  assert.equal(getPreset('zhipu')?.kind, 'openai')
  assert.equal(getPreset('anthropic')?.kind, 'anthropic')
  assert.equal(getPreset('nope'), null)
})

test('isPrivateAddress:IPv4 私网与特殊段全部拒绝', () => {
  for (const ip of [
    '0.0.0.0', '0.1.2.3',
    '10.0.0.1', '10.255.255.255',
    '127.0.0.1', '127.1.2.3',
    '169.254.169.254',
    '172.16.0.1', '172.20.10.5', '172.31.255.255',
    '192.168.1.1',
  ]) assert.equal(isPrivateAddress(ip), true, `${ip} 应被拒绝`)
})

test('isPrivateAddress:公网 IPv4 放行,含私网段的边界外地址放行', () => {
  for (const ip of ['1.1.1.1', '8.8.8.8', '172.15.0.1', '172.32.0.1', '192.169.1.1', '11.0.0.1']) {
    assert.equal(isPrivateAddress(ip), false, `${ip} 应放行`)
  }
})

test('isPrivateAddress:IPv6 回环 / ULA / 链路本地 / v4-mapped 全部拒绝', () => {
  for (const ip of ['::1', '::', 'fc00::1', 'fd12:3456::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1']) {
    assert.equal(isPrivateAddress(ip), true, `${ip} 应被拒绝`)
  }
})

test('isPrivateAddress:公网 IPv6 放行', () => {
  assert.equal(isPrivateAddress('2001:4860:4860::8888'), false)
})

test('isPrivateAddress:v4-mapped 的十六进制分组形式(WHATWG URL 序列化结果)全部拒绝', () => {
  // new URL('https://[::ffff:127.0.0.1]/').hostname 会被序列化成 [::ffff:7f00:1]
  // 而不是保留点分十进制形式,必须按十六进制分组正确解析
  for (const ip of [
    '::ffff:7f00:1',   // ::ffff:127.0.0.1
    '::ffff:a00:1',    // ::ffff:10.0.0.1
    '::ffff:a9fe:a9fe', // ::ffff:169.254.169.254
  ]) assert.equal(isPrivateAddress(ip), true, `${ip} 应被拒绝`)
})

test('isPrivateAddress:完全展开的 IPv6 回环地址拒绝', () => {
  assert.equal(isPrivateAddress('0:0:0:0:0:0:0:1'), true)
})

test('isPrivateAddress:认不出的输入保守拒绝', () => {
  for (const s of ['', 'not-an-ip', '999.999.999.999']) {
    assert.equal(isPrivateAddress(s), true, `${s} 应保守拒绝`)
  }
})

test('validateBaseURLSyntax:必须 https', () => {
  assert.equal(validateBaseURLSyntax('http://api.example.com/v1').ok, false)
  assert.equal(validateBaseURLSyntax('ftp://api.example.com').ok, false)
  assert.equal(validateBaseURLSyntax('https://api.example.com/v1').ok, true)
})

test('validateBaseURLSyntax:畸形 URL 拒绝', () => {
  for (const s of ['', 'not a url', 'api.example.com/v1', 'https://']) {
    assert.equal(validateBaseURLSyntax(s).ok, false, `${s} 应被拒绝`)
  }
})

test('assertPublicBaseURL:字面量内网 IP 拒绝', async () => {
  // dns.lookup 对 IP 字面量直接返回,不发网络请求
  await assert.rejects(() => assertPublicBaseURL('https://127.0.0.1:8000/v1'), BaseURLRejectedError)
  await assert.rejects(() => assertPublicBaseURL('https://192.168.1.10/v1'), BaseURLRejectedError)
  await assert.rejects(() => assertPublicBaseURL('https://[::1]/v1'), BaseURLRejectedError)
  await assert.rejects(() => assertPublicBaseURL('https://169.254.169.254/latest'), BaseURLRejectedError)
})

test('assertPublicBaseURL:字面量公网 IP 放行', async () => {
  await assertPublicBaseURL('https://1.1.1.1/v1')
})

test('assertPublicBaseURL:v4-mapped IPv6 的中括号字面量拒绝(WHATWG URL 会序列化成十六进制分组,曾绕过正则)', async () => {
  await assert.rejects(
    () => assertPublicBaseURL('https://[::ffff:127.0.0.1]/v1'),
    BaseURLRejectedError,
    '::ffff:127.0.0.1(回环)应被拒绝',
  )
  await assert.rejects(
    () => assertPublicBaseURL('https://[::ffff:10.0.0.1]/v1'),
    BaseURLRejectedError,
    '::ffff:10.0.0.1(RFC1918)应被拒绝',
  )
  await assert.rejects(
    () => assertPublicBaseURL('https://[::ffff:169.254.169.254]/latest'),
    BaseURLRejectedError,
    '::ffff:169.254.169.254(云元数据端点)应被拒绝',
  )
})

test('assertPublicBaseURL:公网 IPv6 中括号字面量放行(证明修复没有过度拦截)', async () => {
  await assertPublicBaseURL('https://[2001:4860:4860::8888]/v1')
})

test('assertPublicBaseURL:http 与畸形 URL 也走同一个拒绝路径', async () => {
  await assert.rejects(() => assertPublicBaseURL('http://1.1.1.1/v1'), BaseURLRejectedError)
  await assert.rejects(() => assertPublicBaseURL('nonsense'), BaseURLRejectedError)
})

test('isPrivateAddress:补齐的 IPv4 保留段(CGNAT/阿里云元数据/基准测试/TEST-NET/组播与广播)全部拒绝', () => {
  for (const ip of [
    // 100.64.0.0/10 (CGNAT / Tailscale / 阿里云元数据)
    '100.64.0.0', '100.64.0.1', '100.100.100.200', '100.127.255.255',
    // 198.18.0.0/15
    '198.18.0.0', '198.18.1.1', '198.19.255.255',
    // 192.0.0.0/24, 192.0.2.0/24, 198.51.100.0/24, 203.0.113.0/24
    '192.0.0.1', '192.0.2.1', '198.51.100.42', '203.0.113.99',
    // >= 224 (组播、保留、广播)
    '224.0.0.1', '239.255.255.255', '240.0.0.1', '255.255.255.255',
  ]) {
    assert.equal(isPrivateAddress(ip), true, `${ip} 应被拒绝`)
  }

  // 边界外公网 IPv4 放行
  for (const ip of [
    '100.63.255.255', '100.128.0.1',
    '198.17.255.255', '198.20.0.1',
    '192.0.1.1', '192.0.3.1',
    '198.51.101.1', '203.0.114.1',
    '223.255.255.254',
  ]) {
    assert.equal(isPrivateAddress(ip), false, `${ip} 应放行`)
  }
})

test('isPrivateAddress:补齐的 IPv6 保留段(::/96、NAT64、6to4、Teredo、文档段、组播)全部拒绝', () => {
  for (const ip of [
    // IPv4 兼容地址 ::/96
    '::127.0.0.1', '::7f00:1', '::10.0.0.1', '::8.8.8.8', '0:0:0:0:0:0:7f00:1',
    // NAT64: 64:ff9b::/96 与 64:ff9b:1::/48
    '64:ff9b::127.0.0.1', '64:ff9b::7f00:1', '64:ff9b::100.100.100.200',
    '64:ff9b:1::1', '64:ff9b:1:abcd::1',
    // 6to4: 2002::/16
    '2002::1', '2002:7f00:1::1',
    // Teredo: 2001:0000::/32
    '2001:0000::1', '2001::1', '2001:0:4136:e378:8000:63bf:3fff:fdd2',
    // 文档段: 2001:db8::/32
    '2001:db8::1', '2001:0db8:85a3::8a2e:370:7334',
    // 组播: ff00::/8
    'ff00::1', 'ff02::1', 'ffff::1',
    // v4-mapped 阿里云元数据
    '::ffff:100.100.100.200', '::ffff:6464:64c8',
  ]) {
    assert.equal(isPrivateAddress(ip), true, `${ip} 应被拒绝`)
  }

  // 公网 IPv6 仍然放行
  for (const ip of ['2001:4860:4860::8888', '2606:4700:4700::1111', '2400:3200::1']) {
    assert.equal(isPrivateAddress(ip), false, `${ip} 应放行`)
  }
})

test('assertPublicBaseURL:阿里云元数据与 IPv6 兼容/NAT64/6to4 字面量拒绝', async () => {
  await assert.rejects(() => assertPublicBaseURL('https://100.100.100.200/latest'), BaseURLRejectedError)
  await assert.rejects(() => assertPublicBaseURL('https://[::127.0.0.1]/v1'), BaseURLRejectedError)
  await assert.rejects(() => assertPublicBaseURL('https://[64:ff9b::7f00:1]/v1'), BaseURLRejectedError)
  await assert.rejects(() => assertPublicBaseURL('https://[2002:7f00:1::1]/v1'), BaseURLRejectedError)
  await assert.rejects(() => assertPublicBaseURL('https://[2001:db8::1]/v1'), BaseURLRejectedError)
  await assert.rejects(() => assertPublicBaseURL('https://[ff02::1]/v1'), BaseURLRejectedError)
})
