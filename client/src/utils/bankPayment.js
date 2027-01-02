/**
 * Sends a payment from a bank account. When the recorded balance is too low the server
 * refuses, and it is only sent again if the user confirms.
 * @param {(extra: object) => Promise} send - called with extra fields for the request
 * @returns {Promise} the response, or null when the user decided not to continue
 */
export async function sendBankPayment(send) {
  try {
    return await send({});
  } catch (error) {
    const data = error.response?.data;
    if (data?.code !== 'insufficient_balance') throw error;
    if (!window.confirm(`${data.error}\n\nRecord it anyway? The balance will go below zero.`)) return null;
    return send({ allow_overdraw: true });
  }
}
