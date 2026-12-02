import '@testing-library/jest-dom';
import React from 'react';
import { render, screen } from '@testing-library/react';

jest.mock('../../services/api');
jest.mock('../../context/AuthContext', () => ({ __esModule: true, useAuth: () => globalThis.__tdAuth }));

import api from '../../services/api';
import { setAuth, resetTestState, resetApiMock, authUser } from '../../test-utils';
import CounterOfferModal from '../CounterOfferModal';

beforeEach(() => { resetTestState(); setAuth(authUser()); resetApiMock(api); });

const offer = (overrides = {}) => ({
  _id: 'o1', amount: 40, buyer: 'user123', seller: 'seller1', status: 'countered', currency: 'EUR', ...overrides,
});

describe('CounterOfferModal minimum counter', () => {
  test('a $50 policy floor is converted into the offer currency', () => {
    // The floor is a USD platform amount, so in a euro offer it is €46.00 —
    // displaying "at least €50.00" forced a counter above the policy.
    render(<CounterOfferModal offer={offer()} type="sent" isOpen onClose={jest.fn()} />);

    expect(screen.getByText(/at least €46\.00/)).toBeInTheDocument();
    expect(screen.queryByText(/at least €50\.00/)).not.toBeInTheDocument();
  });

  test('a whole-unit currency steps by one yen, not a hundredth', () => {
    render(<CounterOfferModal offer={offer({ currency: 'JPY', amount: 30000 })} type="sent" isOpen onClose={jest.fn()} />);

    expect(screen.getByText(/at least ¥30,001/)).toBeInTheDocument();
    expect(screen.queryByText(/¥30,000\.01/)).not.toBeInTheDocument();
  });
});
