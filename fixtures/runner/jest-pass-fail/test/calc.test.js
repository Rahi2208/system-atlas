describe('calc', () => {
  it('adds', () => {
    expect(1 + 2).toBe(3);
  });

  describe('nested', () => {
    it('subtracts', () => {
      expect(5 - 2).toBe(3);
    });

    // fails on purpose, every time
    it('always fails', () => {
      expect(2 * 2).toBe(5);
    });
  });
});
