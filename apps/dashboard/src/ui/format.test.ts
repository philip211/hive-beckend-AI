import { describe, expect, it } from 'vitest'
import { plural } from './format'

const WORDS: [string, string, string] = ['экземпляр', 'экземпляра', 'экземпляров']

describe('plural', () => {
  it.each([
    [1, 'экземпляр'],
    [3, 'экземпляра'],
    [5, 'экземпляров'],
    [11, 'экземпляров'],
    [14, 'экземпляров'],
    [21, 'экземпляр'],
    [22, 'экземпляра'],
    [112, 'экземпляров'],
  ])('%i → %s', (count, word) => expect(plural(count, WORDS)).toBe(word))
})
