const axios = require("axios");

// Live searches wait on several airlines. Stay under the 60 second function limit.
exports.SEARCH_TIMEOUT_MS = 50000;
exports.QUOTE_TIMEOUT_MS = 30000;

exports.fetcher_tiqwa = async (url, params = {}, timeout = 15000) => {
  try {
    const response = await axios({
      method: "get",
      timeout,
      maxRedirects: 0,
      url: `${process.env.TIQWA_FLIGHT_API}${url}`,
      headers: { Authorization: `Bearer ${process.env.TIQWA_BEARER_TOKEN}` },
      params,
    });
    return response;
  } catch (error) {
    return error.response;
  }
};

exports.fetcher_ip_details = async () => {
  try {
    const response = await axios({
      method: "get",
      url: `https://ipapi.co/json`,
    });
    return response;
  } catch (error) {
    return error.response;
  }
};

exports.fetcher_paystack = async (url, params = {}) => {
  try {
    const response = await axios({
      method: "get",
      url: `${process.env.PAYSTACK_URL_BASE}${url}`,
      headers: { Authorization: `Bearer ${process.env.PAYSTACK_SECRET}` },
      params,
    });
    return response;
  } catch (error) {
    return error.response;
  }
};
