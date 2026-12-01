def varint(value):
    result = bytearray()
    while value > 127:
        result.append((value & 127) | 128)
        value >>= 7
    result.append(value)
    return bytes(result)


def number(field, value):
    return varint(field << 3) + varint(value)


def string(field, value):
    data = value.encode()
    return varint((field << 3) | 2) + varint(len(data)) + data


def transfer(state, amount):
    return b''.join([
        string(1, 'fixture-transfer-id'), number(2, 1), number(3, state),
        number(4, 9007199254740997), number(5, 9007199254740995),
        number(6, 9007199254740997), number(7, 9007199254740995),
        number(8, 1), number(9, 1), number(10, 0), number(11, amount),
        string(12, ''), number(13, 0), number(14, 1),
        string(100, '[转账]请收款') if state == 1 else b'',
        string(101, '[转账]你无需接收' if state == 1 else '[转账]已收款'),
    ])


def redpacket():
    return b''.join([
        string(1, 'fixture-redpacket-id'), string(2, '恭喜发财，大吉大利'),
        number(3, 1), number(4, 9007199254740997), number(5, 1), number(6, 100),
        string(7, 'fixture-envelope'), number(8, 3),
        string(9, 'https://fixture.invalid/icon'), string(10, 'https://fixture.invalid/cover'),
        string(11, '来自测试用户的红包，请进入手机版企业微信领取'),
        string(12, '来自测试用户的红包，请进入手机版企业微信查看'),
        string(17, '手机版企业微信'), string(18, 'wxwork://fixture-redpacket'),
        string(19, ''), number(22, 1),
    ])
